#!/usr/bin/env node
// A reproducible local model scorecard for the browser brain.
//
//   node tools/agent-score.mjs --provider=ollama --model=qwen2.5:3b --turns=200
//   DEEPSEEK_KEY=... node tools/agent-score.mjs --provider=deepseek --model=deepseek-flash
//
// It starts an isolated world and a byte-accurate holo stub, drives the same
// Mind, planner, memory, coach and prompts the browser uses, and writes a JSON
// scorecard plus a JSONL transcript. No provider key is read by the game server.

import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import http from "node:http";
import net from "node:net";
import WebSocket from "../runtime/node_modules/ws/index.js";
import { loadWorld } from "../runtime/worlddata.mjs";
import { initialState } from "../runtime/world.mjs";
import { loadChannels } from "../runtime/channels.mjs";
import { loadLevels } from "../runtime/levels.mjs";
import { loadQuests } from "../runtime/quests.mjs";
import { hashPassword } from "../runtime/accounts.mjs";
import { requestFor, replyFrom, buildSystemPrompt } from "../runtime/web/ai.mjs";
import { agentProfile } from "../runtime/web/agent-profile.mjs";
import { createAgentCore, beginTurn, decideTurn, recordTurn } from "../runtime/web/agent-core.mjs";
import { seedMapFromLlms } from "../runtime/web/memory.mjs";
import { summarizeRun } from "./agent-stats.mjs";

const args = new Map(process.argv.slice(2).map((arg) => {
  const [key, value = "1"] = arg.replace(/^--/, "").split("=");
  return [key, value];
}));
const provider = args.get("provider") ?? "ollama";
const base = args.get("base") ?? (provider === "deepseek" ? "https://api.deepseek.com/v1" : provider === "bonsai" ? "http://127.0.0.1:8085/v1" : "http://127.0.0.1:11434/v1");
const model = args.get("model") ?? (provider === "deepseek" ? "deepseek-flash" : "qwen2.5:3b");
const turns = Math.max(1, Number(args.get("turns") ?? 200));
const startRoom = Number(args.get("start") ?? 1);
const goal = args.get("goal") ?? "Explore the world, complete quests, keep your own notes and lessons, and stay alive. Use FOCUS as advice, not a cage.";
const seed = Math.max(1, Number(args.get("seed") ?? 1));
const strict = args.has("strict");
const out = args.get("out") ?? `/tmp/agent-score-${provider}-${Date.now()}.json`;
const password = "score-pass";
const name = "score-ai";
const key = process.env.DEEPSEEK_KEY ?? process.env.MODEL_API_KEY ?? null;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const port = () => new Promise((resolve) => {
  const server = net.createServer();
  server.listen(0, "127.0.0.1", () => { const value = server.address().port; server.close(() => resolve(value)); });
});
const until = async (fn, label, ms = 20000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const value = await fn(); if (value) return value; } catch {}
    await wait(100);
  }
  throw new Error(`timeout ${label}`);
};

const world = loadWorld({ mode: "single", path: join(process.cwd(), "world", "data", "world.json") });
const levels = loadLevels();
const quests = loadQuests();
const channels = loadChannels();
const state = initialState(world.rooms, world.npcs, world.objects, startRoom, world.climate, channels.channels, levels.levels, quests.quests);
const roomById = new Map(Object.entries(world.rooms).map(([id, room]) => [String(id), room]));
const zoneByName = new Map(Object.values(world.rooms).map((room) => [String(room.name ?? ""), room.zone ?? null]));
const { salt, hash } = hashPassword(password);
state.accounts[name] = { kind: "legacy", name, characters: [name], passwordHash: hash, salt, tokenHash: null, retired: false, mergedInto: null };
state.identities[name] = {
  kind: "character", owner: name, name, role: 0, level: 3, xp: 300, gold: 0,
  guild: null, guildRank: null, quests: { active: [], completed: [] }, spellbook: [],
  maxMana: 8, questCycles: {}, ignored: [], title: null, memory: { facts: {} },
  duelWins: 0, duelLosses: 0, duelRating: 1000,
};
state.tick = seed;
const dir = `/tmp/agent-score-${process.pid}`;
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "state.json"), JSON.stringify(state));

const webPort = await port();
const telnetPort = await port();
const holoPort = await port();
const holo = http.createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => { body += chunk; });
  request.on("end", () => {
    let answer = "invalid request";
    try {
      const payload = JSON.parse(body).payload;
      const bytes = Buffer.from(payload, "utf8");
      if (bytes.length === 7) {
        const [kind, room, origin, destination, held, amount, free] = bytes;
        if (kind === 0 || kind === 4) answer = "admissible";
        else if (kind === 1) answer = room === origin ? "admissible" : "refused";
        else if (kind === 2) answer = amount <= held && amount <= free ? "admissible" : "refused";
        else if (kind === 3) answer = room === destination ? "admissible" : "refused";
        else if (kind === 6) answer = room >= origin ? "cleared" : "hidden";
      }
    } catch {}
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ outputs: [answer] }));
  });
});
await new Promise((resolve) => holo.listen(holoPort, "127.0.0.1", resolve));

const server = spawn(process.execPath, ["server.mjs"], {
  cwd: join(process.cwd(), "runtime"),
  env: {
    ...process.env,
    WEB_PORT: String(webPort), TELNET_PORT: String(telnetPort),
    STATE_FILE: join(dir, "state.json"), IDENTITY_FILE: join(dir, "identities.json"),
    TRACE_FILE: join(dir, "trace.jsonl"), TELEMETRY_LOG: join(dir, "spans.jsonl"),
    HOLO_URL: `http://127.0.0.1:${holoPort}`, SIGNUP_MODE: "closed", COMMAND_INTERVAL_MS: "0",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
server.stdout.on("data", (chunk) => { serverLog += chunk; });
server.stderr.on("data", (chunk) => { serverLog += chunk; });

const connect = async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${webPort}/`);
  let text = "";
  let stateNow = null;
  let room = "";
  let cursor = 0;
  ws.on("message", (data) => {
    const chunk = String(data);
    text += chunk;
    for (const match of chunk.matchAll(/#state (.*)\r?\n/g)) {
      try { stateNow = JSON.parse(match[1]); } catch {}
    }
    const roomMatch = chunk.match(/^\[(.+)\]$/m);
    if (roomMatch) room = roomMatch[1];
  });
  await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
  const expect = (needle, ms = 15000) => until(() => {
    const index = text.indexOf(needle, cursor);
    if (index < 0) return false;
    cursor = index + needle.length;
    return true;
  }, needle, ms);
  return { ws, text: () => text, state: () => stateNow, room: () => room, expect };
};

const ask = async (system, user) => {
  const started = Date.now();
  const request = requestFor(provider, { base, model, key, ...profile }, system, [{ role: "user", content: user }]);
  const response = await fetch(request.url, {
    method: "POST",
    headers: request.headers,
    body: JSON.stringify(request.body),
    signal: AbortSignal.timeout(300000),
  });
  if (!response.ok) throw new Error(`${provider} ${response.status} ${(await response.text()).slice(0, 200)}`);
  const body = await response.json();
  const parsedReply = replyFrom(provider, body);
  return { text: parsedReply.text, latency: Date.now() - started, usage: parsedReply.usage ?? null };
};

const weak = provider === "ollama" || /qwen|tiny|small|3b|1\.5b|0\.5b|phi|gemma/i.test(model);
const profile = agentProfile({ fast: true, weak, reasoning: "medium" });
const HARNESS_FILES = [
  "runtime/web/agent-core.mjs", "runtime/web/planner.mjs", "runtime/web/mind.mjs",
  "runtime/web/ai.mjs", "runtime/web/memory.mjs", "tools/agent-stats.mjs",
];
const harness = HARNESS_FILES.map((file) => readFileSync(join(process.cwd(), file), "utf8")).join("\n");
const ruleset = createHash("sha256")
  .update(`${harness}\n${buildSystemPrompt({ name, goal, fast: true, deliberate: false })}\n${JSON.stringify(profile)}`)
  .digest("hex")
  .slice(0, 16);
const startedAt = Date.now();
let ai;
const core = createAgentCore({ name, goal, weak, strict, fast: true });
let observation = "";
const transcript = core.transcript;

try {
  await until(() => fetch(`http://127.0.0.1:${webPort}/health`).then((response) => response.ok), "server");
  ai = await connect();
  ai.ws.send(`login ${name} ${password}\n`);
  await ai.expect(`[${world.rooms[startRoom].name}]`);
  await wait(300);
  const llms = await fetch(`http://127.0.0.1:${webPort}/llms.txt`).then((response) => response.text());
  seedMapFromLlms(core.memory, llms);
  const initial = ai.state()?.self ?? null;

  for (let turn = 1; turn <= turns; turn += 1) {
    const stateNow = ai.state();
    if (!stateNow) { await wait(300); continue; }
    const room = ai.room() || stateNow.room?.name;
    const turnData = beginTurn(core, { state: stateNow, observation, room, turn });
    const promptChars = turnData.system.length + turnData.user.length;
    const reply = await ask(turnData.system, turnData.user);
    const decision = decideTurn(core, {
      reply: reply.text, state: stateNow, promptState: turnData.promptState,
      focus: turnData.focus, room: turnData.currentRoom, turn,
      preferExplore: turnData.preferExplore,
    });
    const self = stateNow.self ?? null;
    const roomKey = turnData.promptState?.room?.key ?? turnData.currentRoom;
    const base = {
      latencyMs: reply.latency,
      promptChars,
      replyChars: reply.text.length,
      promptTokens: Number(reply.usage?.prompt_tokens ?? Math.ceil(promptChars / 4)),
      replyTokens: Number(reply.usage?.completion_tokens ?? Math.ceil(reply.text.length / 4)),
      xpBefore: Number(self?.xp ?? 0),
      xpAfter: Number(self?.xp ?? 0),
      levelBefore: Number(self?.level ?? 1),
      levelAfter: Number(self?.level ?? 1),
      hpBefore: self?.hp ?? null,
      hpAfter: self?.hp ?? null,
      maxHp: self?.max_hp ?? null,
      coins: Number(self?.coins ?? 0),
      nextXp: self?.next_xp ?? null,
      deathsSoFar: Number(self?.deaths ?? 0),
      pack: (self?.inventory_names ?? []).length,
      enemies: (self?.enemies ?? []).length,
      tickAfter: Number(stateNow.tick ?? 0),
      zone: zoneByName.get(String(roomKey)) ?? roomById.get(String(roomKey))?.zone ?? null,
    };
    const focusView = turnData.focus ? { kind: turnData.focus.kind, label: turnData.focus.label, target: turnData.focus.target ?? null, route: turnData.focus.route ?? [] } : null;
    const questsView = (turnData.promptState?.self?.active_quests ?? []).map((quest) => ({ id: quest.id, name: quest.name }));
    const offersView = (turnData.promptState?.self?.available_quests ?? []).map((quest) => ({ id: quest.id, name: quest.name, level: quest.level ?? null }));
    if (decision.blocked) {
      observation = decision.observation;
      transcript.push({
        turn, plan: decision.parsed.plan, lesson: decision.parsed.lesson, note: decision.parsed.note,
        command: decision.command, blocked: true, coach: decision.coach.feedback, observation,
        room: turnData.currentRoom, roomKey, ...base, proposed: decision.parsed.command,
        focus: focusView, activeQuests: questsView, availableQuests: offersView, focusForced: false, ownPlan: false, detour: 0,
      });
      console.log(`turn ${turn}: BLOCKED ${decision.command} — ${decision.coach.feedback}`);
      await wait(200);
      continue;
    }
    const before = ai.text().length;
    ai.ws.send(`${decision.command}\n`);
    await wait(provider === "ollama" || provider === "bonsai" ? 900 : 1400);
    observation = ai.text().slice(before).replace(/#(?:state|tick|characters) .*\r?\n/g, "").trim().slice(0, 1500);
    const after = ai.state();
    const tick = after?.tick ?? 0;
    const row = recordTurn(core, {
      command: decision.command, parsed: decision.parsed, coach: decision.coach, observation,
      room: turnData.currentRoom, roomKey, tick, focusForced: decision.focusForced,
      ownPlan: decision.ownPlan, detour: decision.detour, preferExplore: decision.preferExplore,
      turn, focus: turnData.focus, activeQuests: turnData.promptState?.self?.active_quests,
      availableQuests: turnData.promptState?.self?.available_quests,
    });
    Object.assign(row, base, {
      xpAfter: Number(after?.self?.xp ?? base.xpBefore),
      levelAfter: Number(after?.self?.level ?? base.levelBefore),
      hpAfter: after?.self?.hp ?? null,
      tickAfter: tick,
    });
    if (turn % 10 === 0) console.log(`turn ${turn}: ${turnData.currentRoom} · ${decision.command} · focus ${turnData.focus?.kind ?? "none"}:${(turnData.focus?.label ?? "").slice(0, 60)} · forced ${decision.focusForced} · own ${decision.ownPlan}`);
  }
  const final = ai.state()?.self ?? null;
  const endedAt = Date.now();
  const spans = [];
  try {
    for (const line of readFileSync(join(dir, "spans.jsonl"), "utf8").split("\n")) {
      if (!line.trim()) continue;
      try { spans.push(JSON.parse(line)); } catch {}
    }
  } catch {}
  const summary = summarizeRun({
    provider, model, weak, seed, ruleset,
    profile: { fast: profile.fast, weak: profile.weak, reasoning: profile.reasoning },
    transcript, initial, final, identity: final, world, quests: quests.quests,
    levels: levels.levels, memory: core.memory, mind: core.mind, spans, startedAt, endedAt,
  });
  const turnsPath = out.replace(/\.json$/i, "") + ".turns.ndjson";
  writeFileSync(turnsPath, transcript.map((entry) => JSON.stringify(entry)).join("\n") + (transcript.length ? "\n" : ""));
  const summaryPath = out.replace(/\.json$/i, "") + ".summary.json";
  writeFileSync(summaryPath, JSON.stringify(summary, null, 2));
  const sent = transcript.filter((entry) => !entry.blocked);
  const rooms = sent.map((entry) => entry.room).filter(Boolean);
  const counts = {};
  let maxStreak = 0, streak = 0, lastRoom = null;
  for (const room of rooms) {
    counts[room] = (counts[room] ?? 0) + 1;
    streak = room === lastRoom ? streak + 1 : 1;
    lastRoom = room;
    maxStreak = Math.max(maxStreak, streak);
  }
  const topRoom = Object.entries(counts).sort((a, b) => b[1] - a[1])[0] ?? [null, 0];
  const reasons = {};
  for (const entry of transcript) if (entry.coach) reasons[entry.coach] = (reasons[entry.coach] ?? 0) + 1;
  const scorecard = {
    provider, model, weak, seed, ruleset, startedAt, endedAt,
    turns: transcript.length, sent: sent.length, blocked: transcript.length - sent.length,
    score: summary.score,
    progress: summary.progress,
    stats: {
      rooms: summary.rooms, focus: summary.focus, memory: summary.memory,
      latency: summary.latency, commands: summary.commands, blockedByReason: summary.blockedByReason,
    },
    plans: transcript.filter((entry) => entry.plan).length, lessons: transcript.filter((entry) => entry.lesson).length,
    uniqueRooms: new Set(rooms).size, topRoom: topRoom[0], topRoomVisits: topRoom[1], maxSameRoomStreak: maxStreak,
    finalRoom: final?.room?.name ?? ai.room(), level: [initial?.level ?? null, final?.level ?? null],
    xp: [initial?.xp ?? null, final?.xp ?? null], deaths: final?.deaths ?? 0, quests: final?.quests ?? null,
    wielding: final?.wielding ?? null, worn: final?.worn ?? [],
    social: {
      say: sent.filter((entry) => /^say\b/i.test(entry.command)).length,
      tell: sent.filter((entry) => /^tell\b/i.test(entry.command)).length,
      talk: sent.filter((entry) => /^talk\b/i.test(entry.command)).length,
      party: sent.filter((entry) => /^party\b/i.test(entry.command)).length,
    },
    attacks: sent.filter((entry) => /^attack\b/i.test(entry.command)).length,
    focusForced: sent.filter((entry) => entry.focusForced).length,
    preferExplore: sent.filter((entry) => entry.preferExplore).length,
    coachReasons: reasons, mindLessons: core.mind.lessons ?? [], mindNotes: core.mind.notes ?? [],
    transcript,
  };
  writeFileSync(out, JSON.stringify(scorecard, null, 2));
  console.log(JSON.stringify({ out, summary: summaryPath, turnsLog: turnsPath, provider, model, seed, score: scorecard.score.total, turns: scorecard.turns, sent: scorecard.sent, blocked: scorecard.blocked, plans: scorecard.plans, lessons: scorecard.lessons, uniqueRooms: scorecard.uniqueRooms, quests: scorecard.quests, level: scorecard.level, xp: scorecard.xp, deaths: scorecard.deaths, flees: summary.progress.flees, notes: summary.memory.notes.stored, lessonsStored: summary.memory.lessons.stored, preferExplore: scorecard.preferExplore, topRoom: scorecard.topRoom, topRoomVisits: scorecard.topRoomVisits }, null, 2));
} catch (error) {
  console.error(serverLog.slice(-2000));
  console.error(error.stack ?? error.message);
  process.exitCode = 1;
} finally {
  try { ai?.ws.close(); } catch {}
  server.kill("SIGTERM");
  holo.close();
  await wait(300);
}

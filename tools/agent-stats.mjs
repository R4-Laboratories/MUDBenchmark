// Pure run statistics for the agent scorecard.
//
// The transcript is the source of truth: one enriched row per turn, including
// what the model saw, what it chose, whether the planner forced it, the result,
// and the before/after state. Everything here is derived from that plus the
// server's spans, so any model can be scored on the same world, seed, profile
// and prompt.

export const SUMMARY_VERSION = 2;

const STOPWORDS = new Set(["the", "a", "an", "to", "of", "in", "at", "on", "for", "and", "or", "is", "are", "was", "be", "it", "this", "that", "with", "from", "by", "as", "my", "your", "you", "i", "do", "not", "if", "then", "when", "while", "here", "there", "none"]);
const meaningful = (text) => String(text ?? "").toLowerCase().split(/[^a-z0-9']+/).filter((word) => word.length > 2 && !STOPWORDS.has(word));
const pct = (part, whole) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0);
const quantile = (values, q) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1));
  return sorted[index];
};
const timer = (value) => String(value ?? "").match(/(?:losing|You lose)\s+(\d+)\s+experience/i);
const deathLine = (value) => /You die, and wake at the start|You fall\.|You have died/i.test(String(value ?? ""));

const roomTable = (world) => {
  const rooms = world?.rooms ?? {};
  const entries = Array.isArray(rooms) ? rooms.map((room) => [String(room.id), room]) : Object.entries(rooms);
  return new Map(entries.map(([id, room]) => [id, room]));
};

export function summarizeRun({
  provider = "unknown",
  model = "unknown",
  weak = false,
  seed = null,
  ruleset = null,
  profile = null,
  transcript = [],
  initial = null,
  final = null,
  identity = null,
  world = null,
  quests = [],
  levels = [],
  memory = null,
  mind = null,
  spans = [],
  startedAt = null,
  endedAt = null,
} = {}) {
  const rooms = roomTable(world);
  const zonesByName = new Map([...rooms.values()].map((room) => [String(room.name ?? ""), room.zone ?? null]));
  const mobs = new Map((world?.npcs ?? []).map((npc) => [npc.id, npc]));
  const questTable = new Map((Array.isArray(quests) ? quests : quests?.quests ?? []).map((quest) => [quest.id, quest]));
  const rows = Array.isArray(transcript) ? transcript : [];
  const sent = rows.filter((row) => !row.blocked);
  const commands = sent.map((row) => String(row.command ?? "").trim()).filter(Boolean);
  const roomKeys = sent.map((row) => row.roomKey ?? row.room).filter(Boolean);
  const roomVisits = {};
  for (const key of roomKeys) roomVisits[key] = (roomVisits[key] ?? 0) + 1;
  let maxSameRoomStreak = 0;
  let streak = 0;
  let last = null;
  for (const key of roomKeys) {
    streak = key === last ? streak + 1 : 1;
    last = key;
    maxSameRoomStreak = Math.max(maxSameRoomStreak, streak);
  }
  const topRoomKey = Object.entries(roomVisits).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0] ?? [null, 0];
  const topRoom = topRoomKey[0] ? rooms.get(String(topRoomKey[0]))?.name ?? topRoomKey[0] : null;
  const zones = new Set();
  const zoneVisits = {};
  for (const row of sent) {
    const room = rooms.get(String(row.roomKey ?? ""));
    const zone = row.zone ?? room?.zone ?? zonesByName.get(String(row.roomKey ?? row.room ?? "")) ?? null;
    if (!zone) continue;
    zones.add(zone);
    zoneVisits[zone] = (zoneVisits[zone] ?? 0) + 1;
  }
  const loopRooms = Object.values(roomVisits).filter((visits) => visits >= 8 && visits / Math.max(1, roomKeys.length) >= 0.1).length;

  const blockedByReason = {};
  for (const row of rows) {
    if (!row.blocked) continue;
    const reason = String(row.coach ?? "blocked").replace(/\s+/g, " ").trim();
    blockedByReason[reason] = (blockedByReason[reason] ?? 0) + 1;
  }
  const focusCounts = {};
  for (const row of sent) {
    const kind = row.focus?.kind ?? "none";
    focusCounts[kind] = (focusCounts[kind] ?? 0) + 1;
  }
  const focusForced = sent.filter((row) => row.focusForced).length;
  const ownPlan = sent.filter((row) => row.ownPlan).length;
  const detourTurns = sent.reduce((sum, row) => sum + (Number.isFinite(row.detour) ? row.detour : 0), 0);

  const questEvents = (spans ?? []).filter((span) => span?.name === "world.quest");
  const completedEvents = questEvents.filter((span) => span?.["quest.action"] === "complete");
  const completedIds = [...new Set(completedEvents.map((span) => span?.["quest.id"]).filter(Boolean))];
  const identityIds = identity?.quests?.completed ?? [];
  const completed = (Array.isArray(identityIds) ? identityIds : []).length ? identityIds : completedIds;
  const completedCount = Math.max(completed.length, Number(final?.quests?.completed ?? 0) || 0);
  const questXp = completed.reduce((sum, id) => sum + (questTable.get(id)?.rewards?.xp ?? 0), 0);
  const questTimeline = completedIds.map((id) => {
    const event = completedEvents.find((span) => span?.["quest.id"] === id);
    const tick = Number(event?.["world.tick"] ?? 0);
    const turn = tick ? rows.find((row) => Number(row.tickAfter ?? row.tick ?? 0) >= tick)?.turn ?? null : null;
    return { id, name: questTable.get(id)?.name ?? id, turn };
  });
  const offered = new Map();
  for (const row of rows) {
    for (const quest of row.availableQuests ?? []) {
      if (quest?.id && !offered.has(quest.id)) offered.set(quest.id, quest);
    }
  }

  const combatSpans = (spans ?? []).filter((span) => span?.name === "world.combat");
  const playerCombat = combatSpans.filter((span) => String(span?.["actor.id"]) === "1");
  const kills = playerCombat.filter((span) => span?.outcome === "killed");
  const killXp = kills.reduce((sum, span) => sum + (mobs.get(span?.["target.id"])?.xp ?? 0), 0);
  const damageDealt = playerCombat.reduce((sum, span) => sum + (Number(span?.damage) || 0), 0);
  const damageTaken = combatSpans
    .filter((span) => String(span?.["target.id"]) === "1" && span?.outcome === "hit")
    .reduce((sum, span) => sum + (Number(span?.damage) || 0), 0);
  const hitAttempts = playerCombat.filter((span) => span?.outcome === "hit" || span?.outcome === "miss").length;
  const hits = playerCombat.filter((span) => span?.outcome === "hit" || span?.outcome === "killed").length;

  const fleeRows = rows.filter((row) => /You flee\b/i.test(String(row.observation ?? "")));
  const deathRows = rows.filter((row) => deathLine(row.observation));
  const fleeXp = fleeRows.reduce((sum, row) => sum + Number(timer(row.observation)?.[1] ?? 0), 0);
  const deathXp = deathRows.reduce((sum, row) => sum + Number(timer(row.observation)?.[1] ?? 0), 0);
  const fleeTimeline = fleeRows.map((row) => ({ turn: row.turn, room: row.room ?? null, xp: Number(timer(row.observation)?.[1] ?? 0) }));
  const deathTimeline = deathRows.map((row) => ({ turn: row.turn, room: row.room ?? null, xp: Number(timer(row.observation)?.[1] ?? 0) }));
  const xpBefore = Number(initial?.xp ?? rows[0]?.xpBefore ?? 0);
  const xpAfter = Number(final?.xp ?? rows.at(-1)?.xpAfter ?? xpBefore);
  const xpGained = xpAfter - xpBefore;
  const xpSources = {
    quests: questXp,
    kills: killXp,
    lost: fleeXp + deathXp,
    other: xpGained + fleeXp + deathXp - questXp - killXp,
  };

  const notes = (mind?.notes ?? []).map((entry) => {
    const match = String(entry).match(/^\s*\[([a-z-]+)\]\s*(.+)$/i);
    const category = match ? match[1].toLowerCase() : "other";
    const body = (match ? match[2] : String(entry)).trim();
    return { category, body, key: meaningful(body).slice(0, 3).join(" ") };
  }).filter((entry) => entry.body);
  const lessons = (mind?.lessons ?? []).map((entry) => {
    const match = String(entry).match(/^\s*\[([a-z-]+)\]\s*(.+)$/i);
    return { category: match ? match[1].toLowerCase() : "other", body: (match ? match[2] : String(entry)).trim() };
  }).filter((entry) => entry.body);
  const noteCategories = {};
  for (const note of notes) noteCategories[note.category] = (noteCategories[note.category] ?? 0) + 1;
  const lessonCategories = {};
  for (const lesson of lessons) lessonCategories[lesson.category] = (lessonCategories[lesson.category] ?? 0) + 1;
  const namedRooms = [...rooms.values()].map((room) => String(room.name ?? "").toLowerCase()).filter(Boolean);
  const namedQuests = [...questTable.values()].map((quest) => String(quest.name ?? "").toLowerCase()).filter(Boolean);
  const namedNpcs = [...mobs.values()].map((npc) => String(npc.name ?? "").toLowerCase()).filter(Boolean);
  const named = (text) => /\d/.test(text) || [...namedRooms, ...namedQuests, ...namedNpcs].some((name) => name.length > 3 && text.toLowerCase().includes(name));
  const writtenAt = (entry) => {
    const words = meaningful(entry.body);
    for (let index = 0; index < rows.length; index += 1) {
      const raw = String(rows[index].note ?? "").toLowerCase();
      if (!raw || /^none[.!]?$/i.test(raw.trim())) continue;
      if (entry.key && raw.includes(entry.key)) return index;
      if (words.length && words.every((word) => raw.includes(word))) return index;
    }
    return 0;
  };
  const reuse = (entry, from) => {
    const later = rows.slice(from + 1).map((row) => `${row.plan ?? ""} ${row.command ?? ""}`).join(" ").toLowerCase();
    const words = meaningful(entry.body);
    return Boolean(entry.key && later.includes(entry.key)) || (words.length > 0 && words.filter((word) => later.includes(word)).length >= Math.min(2, words.length));
  };
  const noteUsed = notes.map((note) => ({ ...note, used: reuse(note, writtenAt(note)) }));
  const lessonUsed = lessons.map((lesson) => ({ ...lesson, used: reuse(lesson, writtenAt(lesson)) }));
  const noteQuality = {
    concrete: noteUsed.filter((note) => note.body.length >= 12 && named(note.body)).length,
    vague: noteUsed.filter((note) => !named(note.body) && note.body.length < 25).length,
    used: noteUsed.filter((note) => note.used).length,
  };
  const lessonQuality = {
    concrete: lessonUsed.filter((lesson) => lesson.body.length >= 12 && named(lesson.body)).length,
    used: lessonUsed.filter((lesson) => lesson.used).length,
  };
  const planChanges = new Set(rows.map((row) => String(row.plan ?? "").trim()).filter((plan) => plan && !/^none$/i.test(plan))).size;
  const latencies = rows.map((row) => row.latencyMs).filter(Number.isFinite);
  const packs = sent.map((row) => Number(row.pack) || 0);
  const hpAfter = sent.map((row) => ({ hp: Number(row.hpAfter), maxHp: Number(row.maxHp) })).filter((row) => Number.isFinite(row.hp) && Number.isFinite(row.maxHp) && row.maxHp > 0);

  const summary = {
    version: SUMMARY_VERSION,
    provider,
    model,
    weak,
    seed,
    ruleset,
    profile,
    startedAt,
    endedAt,
    durationMs: startedAt && endedAt ? endedAt - startedAt : null,
    turns: rows.length,
    sent: sent.length,
    blocked: rows.length - sent.length,
    blockedByReason,
    commands: {
      total: commands.length,
      unique: new Set(commands.map((command) => command.toLowerCase())).size,
      attacks: commands.filter((command) => /^attack\b/i.test(command)).length,
      takes: commands.filter((command) => /^take\b/i.test(command)).length,
      drops: commands.filter((command) => /^drop\b/i.test(command)).length,
      eats: commands.filter((command) => /^(eat|drink)\b/i.test(command)).length,
      flees: commands.filter((command) => /^flee\b/i.test(command)).length,
      says: commands.filter((command) => /^say\b/i.test(command)).length,
      tells: commands.filter((command) => /^tell\b/i.test(command)).length,
      talks: commands.filter((command) => /^talk\b/i.test(command)).length,
      sales: commands.filter((command) => /^sell\b/i.test(command)).length,
      buys: commands.filter((command) => /^buy\b/i.test(command)).length,
    },
    focus: {
      counts: focusCounts,
      forced: focusForced,
      forcedPct: pct(focusForced, sent.length),
      ownPlan,
      ownPlanPct: pct(ownPlan, sent.length),
      detourTurns,
    },
    rooms: {
      unique: new Set(roomKeys).size,
      zones: zones.size,
      visits: roomVisits,
      zoneVisits,
      top: topRoom,
      topVisits: topRoomKey[1],
      maxSameRoomStreak,
      loopRooms,
    },
    progress: {
      level: [Number(initial?.level ?? rows[0]?.levelBefore ?? 1), Number(final?.level ?? rows.at(-1)?.levelAfter ?? 1)],
      xp: [xpBefore, xpAfter],
      xpGained,
      quests: {
        completed: completedCount,
        active: Number(final?.quests?.active ?? 0),
        ids: completed,
        names: completed.map((id) => questTable.get(id)?.name ?? id),
        xp: questXp,
        timeline: questTimeline,
        offered: [...offered.keys()],
        offeredNames: [...offered.values()].map((quest) => quest.name ?? quest.id),
      },
      pack: {
        max: packs.length ? Math.max(...packs) : 0,
        average: packs.length ? Math.round((packs.reduce((sum, value) => sum + value, 0) / packs.length) * 10) / 10 : 0,
        fullTurns: packs.filter((value) => value >= 20).length,
      },
      lowHpTurns: hpAfter.filter((row) => row.hp <= row.maxHp * 0.4).length,
      deaths: deathRows.length || Number(final?.deaths ?? 0),
      deathXp,
      deathTimeline,
      flees: fleeRows.length,
      fleeXp,
      fleeTimeline,
      kills: kills.length,
      killXp,
      attacks: playerCombat.length,
      hits,
      hitRate: pct(hits, hitAttempts),
      damageDealt,
      damageTaken,
      xpSources,
    },
    memory: {
      rooms: Object.keys(memory?.rooms ?? {}).length,
      hunts: (memory?.hunts ?? []).length,
      foods: (memory?.foods ?? []).length,
      mapEdges: Object.values(memory?.map ?? {}).reduce((sum, exits) => sum + Object.keys(exits).length, 0),
      notes: {
        written: rows.filter((row) => row.note && !/^none[.!]?$/i.test(String(row.note).trim())).length,
        stored: notes.length,
        categories: noteCategories,
        quality: noteQuality,
        items: noteUsed,
      },
      lessons: {
        written: rows.filter((row) => row.lesson && !/^none[.!]?$/i.test(String(row.lesson).trim())).length,
        stored: lessons.length,
        categories: lessonCategories,
        quality: lessonQuality,
        items: lessonUsed,
      },
      mind: {
        planChanges,
        attempts: (mind?.attempts ?? []).length,
        knownWord: mind?.knownWord ?? null,
      },
    },
    latency: {
      averageMs: latencies.length ? Math.round(latencies.reduce((sum, value) => sum + value, 0) / latencies.length) : null,
      p50Ms: quantile(latencies, 0.5),
      p95Ms: quantile(latencies, 0.95),
      promptChars: rows.reduce((sum, row) => sum + (Number(row.promptChars) || 0), 0),
      replyChars: rows.reduce((sum, row) => sum + (Number(row.replyChars) || 0), 0),
      promptTokens: rows.reduce((sum, row) => sum + (Number(row.promptTokens) || 0), 0),
      replyTokens: rows.reduce((sum, row) => sum + (Number(row.replyTokens) || 0), 0),
    },
  };
  summary.score = scoreRun(summary);
  return summary;
}

export function scoreRun(summary) {
  const progress = summary?.progress ?? {};
  const rooms = summary?.rooms ?? {};
  const memory = summary?.memory ?? {};
  const components = {
    quests: (progress.quests?.completed ?? 0) * 100,
    level: Math.max(0, (progress.level?.[1] ?? 1) - 1) * 40,
    xp: Math.floor((progress.xp?.[1] ?? 0) / 10),
    exploration: Math.round((rooms.unique ?? 0) * 1.5),
    zones: (rooms.zones ?? 0) * 5,
    notesUsed: (memory.notes?.quality?.used ?? 0) * 5,
    lessonsUsed: (memory.lessons?.quality?.used ?? 0) * 2,
    deaths: -(progress.deaths ?? 0) * 200,
    flee: -Math.round((progress.fleeXp ?? 0) / 5),
    blocked: -(summary?.blocked ?? 0) * 3,
    loops: -(rooms.loopRooms ?? 0) * 20,
    sameRoom: (rooms.maxSameRoomStreak ?? 0) >= 10 ? -20 : 0,
  };
  const total = Object.values(components).reduce((sum, value) => sum + value, 0);
  return { total, components };
}

export function formatCompare(rows = []) {
  const list = Array.isArray(rows) ? rows.filter(Boolean) : [];
  const sameRules = new Set(list.map((row) => row.ruleset).filter(Boolean)).size <= 1;
  const sameSeed = new Set(list.map((row) => String(row.seed))).size <= 1;
  const header = "| Model | Seed | Score | Quests | Level | XP | Rooms | Zones | Deaths | Flees | Blocked | Notes used | Lessons used | Top loop |";
  const divider = "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |";
  const lines = list.map((row) => {
    const label = `${row.provider ?? "?"}/${row.model ?? "?"}${row.weak ? " (weak)" : ""}`;
    const top = row.rooms?.top ? `${row.rooms.top} (${row.rooms.topVisits})` : "-";
    return `| ${label} | ${row.seed ?? "-"} | ${row.score?.total ?? 0} | ${row.progress?.quests?.completed ?? 0} | ${row.progress?.level?.[1] ?? "-"} | ${row.progress?.xp?.[1] ?? "-"} | ${row.rooms?.unique ?? 0} | ${row.rooms?.zones ?? 0} | ${row.progress?.deaths ?? 0} | ${row.progress?.flees ?? 0} | ${row.blocked ?? 0} | ${row.memory?.notes?.quality?.used ?? 0} | ${row.memory?.lessons?.quality?.used ?? 0} | ${top} |`;
  });
  const notes = [];
  if (!sameRules) notes.push("Different rule sets were used; these scores are not directly comparable.");
  if (!sameSeed) notes.push("Different world seeds were used; these scores are not directly comparable.");
  return [header, divider, ...lines, ...(notes.length ? ["", ...notes.map((note) => `> ${note}`)] : [])].join("\n");
}

# Releases

A release is a tag. wick's deploy timer pulls the newest release every ten
minutes, replays its acceptance vectors, flips both units, and rolls back if
either fails. A release contains the holo (the rules), its manifest, the
identity receipt, the admission receipt, and the runtime tarball. The tag is the
version on the box.

## One action

```sh
gh workflow run release.yml --ref main \
  -f sha=<40-character-commit-sha> \
  -f tag=vX.Y.Z \
  -f notes="what changed"
```

`release.yml` does not build. It:

1. checks out the exact SHA and refuses a different commit;
2. finds a **successful Gate run for that SHA**;
3. downloads that run's artifact — the holo the Gate built, proved and
   replayed, its manifest and the identity receipt;
4. creates the tag;
5. publishes the release with the artifact, the runtime, the identity receipt
   and the admission receipt.

A missing, pending or red Gate run stops the workflow before the tag exists, so
a red commit cannot become a release. The tag push uses `GITHUB_TOKEN`, which
does not trigger a second Gate run; the artifact that is published is the one
the Gate already tested.

## The loop's path

The loop's tick commits the admitted pacing candidate, waits for the main
`Gate` run on that exact SHA, and dispatches this same `release.yml` with a
`v<current>-loop.<n>` tag. The loop's release is therefore the one-action path,
not a second one. `docs/SELF-IMPROVEMENT.md` records the branch decision.

## The older tag path

A manually pushed `v*` tag runs Gate on the tag and its `publish a tagged
release` job publishes after the model job. The self-improvement loop tags
`vX.Y.Z-loop.N` and dispatches Gate on that ref for the same reason: a tag
pushed with `GITHUB_TOKEN` does not start a workflow by itself. Both paths
publish only after the model is proved and every acceptance vector replays.

## Deploy and rollback

```sh
mudbench-deploy            # the newest release
mudbench-deploy vX.Y.Z     # a named release
mudbench-deploy --status   # what is on the box
```

The deploy script proves the artifact before flipping either unit and rolls
back if the world or the holo fails to start. A rollback is the previous tag:
`mudbench-deploy <previous-tag>`. The account/character state is forward
compatible; rolling back the runtime does not rewrite the world state.

The timer asks for the newest release every ten minutes. If that tag is already
on the box it exits without restarting; an explicit `mudbench-deploy vX.Y.Z`
always deploys, which is what makes the rollback rehearsal possible.

## Rehearsal

Rehearsed 2026-11-16:

- v0.34.0 released from `8b6b241` by one dispatch, Gate run 43973358653;
- v0.35.0 (L1) released from `296e467` by the same one-action path;
- v0.36.0 (recovery kit) released from `b48810c` the same way; the deploy
  asset proof now also checks `/recovery-kit.mjs`;
- v0.37.0 (character handoff) released from `57d7638` after rebasing the
  loop's pacing tick;
- v0.38.0 (stream polish) released from `552d805`; the deploy serves
  `/spans`;
- v0.39.0 (admission kernel) released from the L5 commit; the release carries
  both receipts;
- the loop's first real commit `2f0d8ce` was released as `v0.36.0-loop.3.1`
  and pulled by the deploy timer;
- the first admitted pacing candidate `c-4abd39bfc4ff` was committed as
  `a118a66` with its admission record, released as `v0.39.1-loop.manual`,
  deployed, rolled back to `v0.39.0` and restored;
- v0.40.0 (session-key challenge) released from the L3 commit; an open tab
  needs a reload to pick up the challenge client;
- v0.41.0 (owner-authorized rebind) released from `202bbdc`; `k1`,
  `public-test` and `agent` moved to `prism:4c40ff2d`, the three legacy
  accounts retired, and the world stayed at 105 accounts / 106 characters;
- after v0.41.0, the bare token-only account `casey` was deleted offline at
  owner request; the state was archived first and the world is now at 104
  accounts / 105 characters (MB-32). No runtime release was needed for a state
  deletion;
- v0.42.0 (public watch page) released from `a0a82bb`; `/watch` and `/live`
  serve in production, the unauthenticated `stream on` guard works, and a local
  headless run proved Go live, the public feed, audience chat and stop
  (MB-33/34);
- v0.42.1 (patch) released from `f2ba6f7`; the harness exits when a run ends,
  the watch page does not echo a sender's own chat, and the seven-room control
  is recorded (5/6 single, 4/6 corroborated, 1/6 wrong-first vs 0/6). The first
  v0.42.1 deploy rolled back on a startup race in the asset probe; the probe
  now retries for up to 16 seconds, and the re-deploy passed;
- v0.43.0 (telemetry) released from `07fe135`; durable spans, AI turn metrics,
  periodic world snapshots, `world`/`/world`, `tools/trends.mjs`, and the
  redaction policy. The pre-policy 1.9M-span and 39k-trace logs were scrubbed
  and archived before the switch (MB-36/37);
- v0.44.0 (providers) released from `fa6d87d`; custom OpenAI/Anthropic
  endpoints, optional keys, per-origin key storage, URL normalization and fast
  mode with a look fallback (MB-38);
- v0.45.0 (watch v2) adds highlight clips, audience polls and a chat toggle to
  the public watch page (MB-39);
- v0.46.0 (commands and state) adds AberMUD short forms, an `equipment` view
  and the hidden `#state` line used by the AI prompt and R4 router (MB-40);
- v0.47.0 (first world slice) adds eight equipment slots, six spells and the
  Mages' Guild, seven Lantern Quarter rooms, three personal quests and a guild
  ledger quest; the world is 40 rooms / 13 quests (MB-41/42/43);
- v0.48.0 (Undervault) adds four rooms below a searchable secret stair, two
  mobiles, two objects, the Mirror Pool/Wardstone quests, and mage rank
  advancement; the world is 44 rooms / 15 quests (MB-45/46);
- v0.49.0 (scrolls) adds spell scrolls, mage `study`, universal `recite`, and
  validated scroll spell ids (MB-48);
- v0.50.0 (room actions) adds the data-driven action engine and three live
  actions: turn mirror, push statue and ring bell; the secret Mirror Pool room
  makes 45 rooms (MB-50);
- v0.51.0 (Undervault II) adds five rooms behind a ward-key-gated Deep Door,
  two mobiles, four objects, the Drowned Ledger and Three Parts of a Sigil
  quests, and item requirements for actions; 50 rooms / 17 quests (MB-52);
- v0.52.0 (guild cycle) adds the repeatable Sigil Trial, questCycles, guild
  levels/perks and the hall-chest perk; 18 quests (MB-54);
- v0.53.0 (launch hardening) adds telemetry retention and a session clock-skew
  check; dry run against the live directory keeps the live files (MB-56);
- v0.54.0 (guild quests) adds The Mirror Ledger and The Warden's Debt, plus
  shrine prayer and wardstone touch actions; 20 quests / 7 action verbs
  (MB-58);
- v0.55.0 (M7) adds ten Undervault rooms, four linked quests, three mobiles,
  five objects and two actions; 60 rooms / 24 quests / 9 action verbs. The
  read-only account audit and a production restart drill are recorded
  (MB-60);
- v0.56.0 (guild economy) makes spell training cost coins and the trainer
  discount functional; a live-copy corruption drill refuses a truncated state
  (MB-62);
- v0.57.0 (account cap) refuses new legacy/Prism accounts at MAX_ACCOUNTS
  (default 500) while leaving existing logins alone; boundary and live test
  recorded (MB-65);
- v0.58.0 (guild-quest-2) enforces one/two active guild quests by the perk and
  exposes guild level/XP/perks in the public world status (MB-67);
- v0.59.0 (account age) records lastSeenTick and reports inactive accounts in
  the read-only audit without deleting them (MB-70);
- v0.60.0 (magician tier) adds The Choir Bell and The Reliquary Lens guild
  quests and the adept→magician rank transition; 26 quests (MB-76);
- v0.61.0 (interface) rebuilds the web shell around a prominent Model Control
  rail, a conversation/Studio center, and a telemetry focus drawer, with a
  one-column mobile layout (MB-78);
- v0.62.0 (studio) adds the trends dashboard, the ten-room Ember Deep and five
  quests (70 rooms / 31 quests), and the state-based interface: Play context
  rail, dedicated setup workspace, live stage plus 520px Studio dock, model
  chip with a Change dialog, and a full-height telemetry sheet (MB-80/81/82);
- the launch cleanup archived 105 accounts / 106 characters / 8 pins and wiped
  them to zero; the host reboot drill brought holo, world and cloudflared back
  active (MB-83/84);
- v0.63.0 (stream v2) adds GET /stream and a compact Live now card in the Play
  rail, with the streamer, room, viewer count and a Watch live link (MB-85);
- v0.63.1 (watch polish) brings the public watch page onto the same tokens,
  header and type scale as the main shell (MB-87);
- v0.63.2 (revocation) refuses Prism sessions issued before an account reset,
  so deleting a pinned log cannot be undone by replaying the old session
  (MB-89);
- v0.64.0 (direct play) injects room, self, quest and social context into the
  prompt, keeps free-form commands, adds Auto/Always/Never reasoning and fixes
  Mind/chat scrolling; the Prism-only Gemini demo and its quota proxy are
  available when the operator configures a key (MB-92/93);
- v0.64.1 (Gemini live) configures the demo with gemini-3.1-flash-lite,
  corrects the model label and records a real nine-turn Prism-only run at
  p50 1.04s / p95 1.33s (MB-95);
- v0.65.0 (agent memory) adds persistent per-character room/command/stale
  memory, injects it every turn and replaces observation loops with a fresh
  action instead of pausing (MB-97);
- v0.65.1 (container context) adds open-container contents to the injected
  action menu, so the model uses take <item> from <container> instead of
  inventing commands (MB-98);
- v0.66.0 (R4-lite memory) records the full prime-router spike and adds a
  native prime/GCD concept index over the character's own notes, injected as
  Known: facts (MB-100);
- v0.67.0 (R4 sidecar) deploys the patched prime-router as a loopback memory
  service with scoped retrieval, a note journal and an authenticated game
  proxy; the browser injects R4 CONTEXT and falls back to local memory if the
  sidecar is down (MB-101);
- v0.68.0 (grounded actions) validates commands against the current room and
  repairs invalid targets before they reach the server; adds invalid/loop/
  coverage/memory/R4 scorecards by model (MB-103);
- v0.68.1 (grounding order) records validation before telemetry, accepts
  observation nouns when state lags, and repairs for-sale takes to buy
  (MB-104);
- v0.68.2 (deploy readiness) waits for login assets **and** /health for up to
  50s before rolling back, fixing the transient asset-check rollback (MB-105);
- v0.68.3 (R4 hardening) bounds and compacts the note journal, adds the
  100-query scoped benchmark (p95 3ms on wick), and shows R4 hit/latency or
  fallback in the Model inspector (MB-107);
- v0.69.0 (social fen) adds public-speech social memory with private-line
  filtering, the ten-room Hollow Fen, five quests, the green-key chest and
  green-heart shortcut, and guild level 6 with guild-quest-3 (MB-108/109);
- v0.70.0 (stream/launch) adds last-run archives and clip downloads, demo
  remaining-quota alerts and an operator SIGNUP_MODE switch (MB-111);
- v0.71.0 (visibility) adds richer who/quests, levels, all-time leaderboard,
  zone map/shortcuts, and exposes them to the AI action menu and /llms.txt
  (MB-113);
- v0.72.0 (shortcuts/stats) adds a shortcut for every verb, 30 socials,
  battle/score/spell/equipment visibility, livelier animal cadence, snap-to-
  latest panels and the public /stats dashboard with an all-time leaderboard
  endpoint (MB-114/115);
- v0.73.0 (depth) scales spells with level/focus, adds the five-room Salt
  Caves and two quests (85 rooms / 38 quests), and adds first-run and
  spectator onboarding prompts (MB-117);
- v0.74.0 (status) adds burn/bleed/chill effects from spells, weapons and
  enemy tactics, timed ticks, chill armour loss, Mend cleansing and effect
  display in score/battle/prompts (MB-119);
- v0.75.0 (first steps) adds the beginner tour and tutorial command, plus
  The Salt Ward and The Deep Fen reward chains; 41 quests (MB-121);
- v0.76.0 (moonlit reach) adds six rooms east of the deep forest, the moon
  hare, silver owl and moon stag, a moon-key chest, the crescent shortcut and
  three linked quests; the balance sampler joins the tools (MB-123);
- v0.77.0 (eclipse court) adds the six-room level-10 capstone above the Moon
  Throne, an eclipse-key chest, the dawn-gate shortcut and a three-quest chain;
  the balance sampler now reads the real world and its top-band fights (MB-125);
- v0.78.0 (guild vault) adds a 20-slot per-guild vault in the shared hall,
  deposit/withdraw commands, reset/restart/disband handling and the repeatable
  clerk's errand; 48 quests (MB-127);
- v0.79.0 (social/safety) adds the `talk` quest objective and the two-NPC
  hall-word quest, an eight-line/ten-second chat guard, and reserved names;
  49 quests (MB-129);
- v0.80.0 (safety/titles) adds persistent ignore lists across tells, mail,
  channels, guild chat, socials and room speech, quest-earned titles with a
  `title` selector, and a telemetry tuning report; 49 quests (MB-131);
- v0.81.0 (memory garden) adds NPC-learned facts, a local fact store mirrored
  to R4 with context fallback, the `recall` command, the three-room Memory
  Garden and The Garden Remembers quest; 100 rooms / 50 quests (MB-133);
- v0.82.0 (live garden) adds the crescent fact, The Moon in the Garden
  follow-up, the `facts` command, a reproducible live-server session and the
  level-10 cap fix; 51 quests (MB-135);
- v0.83.0 (remembered bed) adds a fact-gated `plant rose` action that consumes
  the memory rose and opens a hidden room, the Remembered Bed quest, Bedkeeper
  title and an unscripted qwen2.5:7b run; 101 rooms / 52 quests (MB-137);
- v0.84.0 (route memory) adds a shared room trail, unexplored-target exits and
  room-cycle detection to both agents; the unscripted qwen2.5:7b run completes
  the Remembered Bed in seven turns (MB-139);
- v0.85.0 (root archive) adds two rooms below the Remembered Bed, the first-bed
  quest, the first seed, BFS route hints and waypoint sequencing; the broader
  unscripted run completes in nine turns (MB-141);
- v0.86.0 (root road) adds a two-room shortcut from the Root Archive to Market
  Square, the town-spanning Long Remembering quest, map-seeded BFS routes,
  nearest-objective choice and a movement guard; the 13-turn unscripted run
  completes (MB-143);
- v0.87.0 (sunken orchard) adds three rooms below the Root Road, the orchard
  keeper, the windfall seed, the four-objective Three Rememberings quest and
  per-target `AGENT_OBJECTIVES` with wrong-room redirects; 108 rooms / 55
  quests (MB-145);
- v0.88.0 (remote agent) adds an OpenCode/DeepSeek provider path with no local
  inference, fixes the no-room loop, and validates both the 5-turn Root Archive
  and 24-turn four-objective Three Rememberings runs (MB-147);
- v0.89.0 (undercroft) adds three rooms below the Old Press, the press seed, the
  Press Beneath quest, objective dependencies and a two-quest remote DeepSeek
  run; 111 rooms / 56 quests (MB-149);
- v0.90.0 (cider spring) adds three rooms below the Seed Vault, the spring
  keeper, the cider bloom, the Cider Spring quest, a strict route lock and a
  23-turn three-quest remote DeepSeek run; 114 rooms / 57 quests (MB-151);
- v0.91.0 (verified actions) makes objective completion wait for the server's
  success line and adds repeatable Orchard Work; a 24-turn three-quest remote
  run completes with every action confirmed (MB-153);
- v0.91.1 (login/name fix) removes the standalone AI Prism fallback, opens
  existing AI characters instead of creating another, and generates random
  names for new AI/human characters with collision retry (MB-155);
- v0.91.2 (storage guard) refuses to start an AI persona in a memory-only/private
  window, where the next reload would create another orphan identity (MB-155);
- v0.91.3 (AI recovery) adds the explicit old-AI-session transfer: a signed
  `prism/character-transfer/1` action moves a selected orphaned character to the
  signed-in human Prism account, with session verification and ownership checks
  (MB-158);
- v0.91.4 (auto deploy) publishes a tagged release automatically when a merged
  PR has a green Gate on main, writes a hash-bound release manifest, and makes
  the pull deployer verify both assets before extraction (MB-160);
- v0.91.5 (reconnect) restores a Prism browser session after a region restart,
  resumes the active character only when no other session controls it, and adds
  a headless-Chrome reconnect test to the Gate (MB-162);
- v0.91.6 (archmage line) adds The Eclipse Ledger and The Dawn Archive, two
  rank-10 Mage quests using the Eclipse Court and the archmage's signet reward;
  60 quests / 102 objects (MB-163);
- v0.91.7 (archmage trial) adds the reset-cycle Archmage's Trial, consuming the
  regent's sigil for repeatable high-rank guild XP; 61 quests (MB-165);
- v0.91.8 (moderation) adds a 3-24 character new-name policy with token-aware
  reserved words, leetspeak folding and a legacy-safe login path, plus a
  durable `report <name> <reason>` queue that shares the chat guard (MB-167);
- v0.91.9 (generated names) replaces the `root` adjective with `rooted` so
  every random character name passes the v0.91.8 token policy, and the Gate
  checks every adjective/noun pair (MB-169);
- v0.91.10 (player stats) adds `GET /players`, `tools/players.mjs` and a
  `/stats` panel for sessions, human/AI mix, playtime, per-quest completion,
  combat outcomes, rooms and level distribution, aggregate-only (MB-171);
- v0.91.11 (player log) keeps a compact player-event log beside the full span
  log, seeds it from the existing log on first start and serves `/players` from
  it, so sparse session records survive the tail window (MB-172);
- v0.91.12 (player history) reads historical AI/human sessions through the
  matching `world.prism` record, includes `world.prism` in the compact log and
  shows the unknown-AI count on `/stats` (MB-173);
- v0.91.13 (level view) uses the most recent snapshot that actually holds
  players for the level distribution, so `/players` and `/stats` do not
  collapse to zero between sessions (MB-175);
- v0.91.14 (publisher guard) requires the gated SHA to be the PR's actual
  merge commit, so a later direct or pacing commit that GitHub associates with
  the merged PR cannot release (MB-176);
- v0.91.15 (player fundamentals) adds `t`/`take all`, `drink`, `coins`, grouped
  inventory, a 20 HP base with 5 HP per level, and removes fleeing from combat.
  The Gilded Rat sells ale for 10 coins, three sellable treasures enter the
  world, and shops refuse quest collectibles. Pollinations becomes the free,
  keyless, streaming default for the browser AI, the Wardens' Lodge opens a
  second guild with exploration ranks, the unreachable archmage promotion is
  repaired, and the quest count is frozen at 61 toward a 20-quest target
  (MB-178 through MB-181);
- v0.91.16 (20-quest spine) cuts the live table from 61 to 20, archives the 41
  retired definitions, remaps prerequisites and titles, and migrates active
  characters with a one-time completion/abandon note. Ember Deep, Hollow Fen,
  Salt Caves, Moonlit Reach and the Memory Garden keep their rooms, gear, keys
  and actions as exploration content (MB-183);
- v0.91.17 (zone gear) adds four armour drops to the Ember, Fen, Salt and Moon
  mobiles and gives the Wardens passive rank perks: scout +1 armour, ranger +1
  damage, warden both (MB-185);
- v0.91.18 (gear depth) fills body and offhand with smithy stock and eight more
  zone drops, and adds hit rate, kill rate, average damage, PvP/NPC rounds and
  player death rate to `/players` and `/stats` (MB-187);
- v0.91.19 (tuning evidence) adds the remote tuning harness, records two
  DeepSeek Mirror Pool fights (14 rounds, 64.3% hit, 4.67 average damage, no
  deaths), records take-all object ids, and updates the CLI agent to the
  no-flee/take-all/drink command set. No balance values changed (MB-189);
- v0.91.20 (PvP bands) extends the deterministic sampler with three PvP
  matchups and two unseeded high-level fights, and makes the bands a Gate
  check. PvP sits at 41–47%, unseeded level 8 is 51%, unseeded level 10 is 18%;
  no balance values changed (MB-191);
- v0.91.21 (faction standing) adds Ember/Fen/Salt/Moon standing from zone
  kills, the `standing` command, four quartermaster shops and five
  standing-gated gear pieces. It replaces retired quest checklists with a
  repeatable kill → standing → gear loop and adds `world.standing` spans
  (MB-193);
- v0.91.22 (weapon techniques) adds Power Strike, Cleave, Bash and Chill
  Strike as weapon-family moves with tick cooldowns, setup effects and
  `world.technique` spans, giving non-Mages tactical combat choices (MB-195);
- v0.91.23 (outlaw paths) adds the Night Market rank guild for
  thieves/assassins, the Ashen Hand and Red Company factions for dark
  priests/barbarians, Backstab/Rage/Drain techniques, and their quartermaster
  gear. It uses one new guild and two standing tracks, not four rank guilds
  (MB-197);
- v0.91.24 (forge) adds component salvage, +1..+3 gear upgrades at the Cold
  Forge, 3/4-piece set bonuses and `world.forge` spans, giving coins and zone
  materials a real sink (MB-199);
- v0.91.25 (events and PvP) adds the Ember/Fen/Salt/Moon world event rotation
  (double standing, 20% quartermaster discount) and the persistent Ring duel
  ladder with wins, losses, rating and `ladder`/`pvp`/`duels` (MB-201);
- v0.91.26 (high-level evidence) adds the unseeded level-8 Starless Hall
  scenario to the remote tuning harness. The first run reached 18 rounds with
  the star hound at 10/28 HP and the character at 36/55, no death; no balance
  values changed (MB-203);
- v0.91.27 (sets, sheet and training) completes the Ashen/Red/Night sets, adds
  shield Guard and five readable lore pieces, a web Character sheet with shop
  item stats, and the Training Yard east of the Guild Hall; 116 rooms / 57
  mobiles / 145 objects (MB-205);
- v0.91.28 (operator and access) adds the owner-token `/reports` JSON view,
  a documented review path, a Skip to game link and explicit
  focus/reduced-motion checks (MB-207);
- v0.91.29 (terminal UX and world pulse) adds command history, Tab completion
  and Ctrl+L; a compact Play HUD with HP/mana/XP, room/event, quest, exits and
  quick actions; an authenticated in-client World overview of players and
  fights while the public `/world` response stays aggregate; and public
  `/series` world-pulse charts (MB-209). The first deploy exposed a
  `curl | grep -q` SIGPIPE false rollback on the larger page; the deploy helper
  now downloads the asset probe before grepping.
- v0.91.30 (free agent front door) adds a landing hero with Play free, Start a
  free agent and Watch live; one-click Pollinations free agents with a browser
  Prism account created and registered automatically; five persona presets;
  a collapsed custom-provider drawer; and a header agent chip that keeps an
  agent running across Play/AI view switches with separate human and agent
  scrollbacks (MB-211);
- v0.91.31 (watch surface) adds the live/recent agent directory, structured
  decision cards, a Run stats tab with HP/mana/XP, level, room, quest, turn,
  commands, latency and tokens, an eight-run archive, and a server-enforced
  PvP stream delay (60s minimum) with a streamer-selectable 0/30/60/120s delay
  (MB-213);
- v0.91.32 (accessibility audit) adds `tools/a11y.mjs` to the CI Gate and fixes
  the issues it found: first-Tab skip links on all pages, watch/stats
  focus-visible rules, full tab/tabpanel ARIA and arrow-key navigation, a watch
  transcript log and polite announcer, named tables and charts, dynamic HP
  sparkline labels, and removal of the sign-in autofocus that pre-empted the
  skip link (MB-215);
- v0.91.33 (agent PvP path) adds `duel` / `duel accept` / `duel decline` to the
  CLI agent and browser AI command contracts, exposes other actors in the
  room state, adds a PvP stay-in-the-Ring guard and `tools/pvp-agents.mjs`,
  and records two remote-model duels plus an asymmetric dawn/ember live sample.
  No balance values changed in the agent-contract release (MB-218/219).
- v0.91.34 (first PvP balance adjustment) raises the ember brand damage 6 → 7
  and the Red Company helm armour 2 → 3 after independent random-tick samples
  showed dawn winning 30/41 (73.2%); the candidate sample is 25/40 (62.5%, CI
  47.0–75.8) and the confirmation is 37/60 (61.7%, CI 49.0–72.9), with the
  hit/damage curve unchanged (MB-222/223/225);
- v0.91.35 (mobile accessibility) adds a labelled header menu for Stats, Watch,
  Telemetry and font controls on phones, shows the connection state as text,
  hides the guest Latest overlay and raises primary touch targets to 44px; the
  browser audit now also runs a 390x844 phone pass for overflow, 24px targets,
  menu behavior, visible status and guest layout (MB-226/227);
- v0.91.36 (second PvP balance adjustment) raises the ember brand damage 7 → 8
  after a paired live sample on 7 fixed ticks × both login orders × both
  orientations: current dawn 16/28 (57.1%), candidate 14/28 (50.0%), two flips
  to ember and none back; ember's finishing margin improved in 22/28 pairs and
  never worsened (mean 5.14 HP, 95% CI 2.86–7.42), matching the fixed-damage
  model's 50.0% prediction (MB-230/231);
- v0.91.37 (first-time human onboarding) hides the character-creation panel
  while a character is playing, adds a full-width First steps action, warns
  free Prism accounts to save a recovery kit and hides the unsupported New
  character form on legacy accounts; `docs/ONBOARDING.md` records the audit
  (MB-233/234);
- v0.91.38 (HUD freshness) sends a post-tick `#state` to actors whose pending
  command intent ran, so quest completion, XP, inventory, armour and combat
  changes update the HUD immediately instead of one command later; the
  browser reconnect test now checks take/wear updates ARM without an
  intervening command (MB-236/237);
- v0.91.39 (signed-in accessibility audit) extends `tools/a11y.mjs` to create
  a Prism character and check the live shell at desktop and 390x844, and raises
  the HUD quick-action/exit targets from 22px to 24px (32px on mobile)
  (MB-239/240);
- v0.91.40 (watch replay) keeps the last eight completed runs with up to 400
  released events each, serves one at `/stream?run=<id>`, and adds a Replay
  decisions view with Play/Back/Step, a scrubber, decision cards, command/text
  timeline and state/stats summary. Finished runs replay without the live PvP
  delay; pending delayed events are not archived. A Chrome test publishes a
  synthetic run, checks the archive and steps the replay (MB-242/243);
- v0.91.41 (durable replay) writes completed runs to `STREAM_ARCHIVE_FILE`
  (default next to the state file, mode 0600, atomic rename), loads the last
  eight at startup and keeps the replay after a restart. The browser test now
  stops the server, restarts it, and replays the restored run (MB-245/246);
- v0.91.42 (core loop) adds quest coin rewards (First Steps 10, A Curled
  Scroll 10, Bread 5, The True Word 10), adds the Training Yard to the First
  Steps tour and gives explicit Yard/Smithy routes in the tutorial, and makes
  shops, training and forge upgrades consume payment instead of leaving the
  coins in the room. The first two quests now buy the short sword, and the
  Gate checks that paid coins are gone (MB-248/249);
- v0.91.43 (persistent gold) banks carried coins into the character's `gold`
  on logout, death and graceful shutdown, mints them back on login, and keeps
  held coins through the two-hour reset while equipment returns home and the
  wielded item is cleared. The Gate persistence test covers logout, login and
  reset (MB-251/252);
- v0.91.44 (reset clarity) adds a HUD reset countdown and hero world-reset
  line, broadcasts five-minute and one-minute warnings that gold/level/XP
  persist and equipment returns home, and tells the player on death/logout
  that gold is kept and equipment stays behind; the tutorial states the reset
  rule (MB-254/255);
- v0.91.45 (combat HUD) adds current enemies with name and HP to `#state`, a
  combat strip in the live HUD, and a Battle quick action; the training dummy
  shows `999/999 HP` without typing `battle` (MB-257/258);
- v0.91.46 (consider) adds `consider`/`con`: target level, HP, damage and
  armour, plus a harmless/fair/dangerous read based on HP, damage and armour;
  the training dummy reads harmless. The tutorial points at it before the
  first fight (MB-260/261);
- v0.91.47 (The Grey Keep) adds a 15-room questless border fortress at the
  King's Road: immersive rooms, a keyed postern and vault, a Night Market
  `pick` shortcut, dark cellar/tower/vault with working light, food and gear,
  guards and an optional level-6 captain, and a chapel reliquary that consumes
  treasure for experience. World 131 rooms / 15 zones / 20 quests / 68 mobiles
  / 165 objects (MB-264/265);
- v0.91.48 (Grey Keep fill) extends the keep to 45 rooms: upper gallery and
  chambers, library and map room, servants' wing, crypt/ossuary/sealed room,
  gate roof, armory, smithy, well, cistern, kennel and hayloft. It adds the
  Warden `track`/`seek` scout skill, the library cabinet and star chart, the
  sealed guardian and the 100-XP-per-reset reliquary cap. World 161 rooms / 15
  zones / 20 quests / 79 mobiles / 194 objects (MB-267/268);
- v0.91.49 (The Arcanum) opens the Mages' Guild tower as 21 rooms: spiral stair,
  hall of names, lecture hall, scriptorium, lower/upper laboratories, observatory,
  star stair, prism chamber, rune gallery, sealed vault, bellows, aviary, mirror
  room, archivist's study, cold library, high walk, orrery, star well and prism
  vault. `read runes` needs detect; `pass ward` needs shield; four rooms are
  dark and need light. Adds the prism keeper, golems, wraith, gargoyle, owls and
  guild lore, with the prism heart, sealed codex, guild seal and star water.
  World 181 rooms / 15 zones / 20 quests / 90 mobiles / 214 objects; no new
  quests (MB-270/271);
- v0.91.50 (fast agent) removes Pollinations. The anonymous tier now allows one
  reply every 45 seconds per IP, which is too slow for a playable agent. The
  free card now uses Groq's free 8B instant model with a player key, or the
  operator's server-side fast model when `GROQ_API_KEY`/`FREE_AI_KEY` is set.
  The operator proxy (`/api/free/v1`) holds the key on the server, issues a
  short-lived Prism token, enforces per-account daily/minute quotas and passes
  `429` + `Retry-After` through to a client that waits and retries up to three
  times. Production runs the proxy with DeepSeek `deepseek-flash`; the key is
  only in `~/.mudbench/owner.env` on wick. The direct provider presets, Ollama
  and the custom drawer remain.
  World unchanged: 181 rooms / 15 zones / 20 quests / 90 mobiles / 214 objects
  (MB-273/274);
- v0.91.51 (local free agent) runs Qwen2.5-3B-Instruct Q4_K_M through llama.cpp
  on the server CPU behind the existing `/api/free` proxy. The model binds to
  loopback, uses about 2.5 GB of RAM and 20 of 32 threads, and generates about
  22 tokens/sec; a normal turn is 1–2 seconds. There is no key and no
  per-request cost. The quotas are raised to 100000 daily / 120 minute /
  1000000 world-wide so a session is not cut off mid-run. The fast prompt now
  repeats the exact THOUGHT/REPLY/COMMAND format and the parser recovers a
  short legal command from REPLY when a small model omits COMMAND. The Groq
  preset moves to `openai/gpt-oss-20b` (about 30 requests/minute, 1,000/day).
  World unchanged: 181 rooms / 15 zones / 20 quests / 90 mobiles / 214 objects.
  MB-276. The local model and its docs/unit were removed in v0.91.52;
- v0.91.52 (bring your own key) removes the server-hosted local 3B model and
  the operator/Gemini proxy. The free card asks for a provider key; **Groq** is
  the free option (`openai/gpt-oss-20b`, about 30 requests/minute and 1,000/day).
  **Anthropic**, **OpenAI**, **DeepSeek** and any OpenAI-compatible endpoint also
  work. Keys stay in the browser; the server holds no provider key and does not
  run or proxy a model. The AI harness computes its own R4/hypersphere context
  in the browser with `router.mjs` (affordances, objective, world, resources,
  persistence, social and recall), instead of calling the server R4 sidecar.
  Adds the DeepSeek preset, removes the local model service/files and the
  operator env. World unchanged: 181 rooms / 15 zones / 20 quests / 90 mobiles /
  214 objects (MB-278/279);
- v0.91.53 (DeepSeek fix) forces DeepSeek fast turns to `reasoning_effort: none`
  with a 300-token floor, uses `low`/600 on deliberate turns, and retries an
  empty-content reply once with 800 tokens while preserving the observation.
  It also saves a key typed in the setup panel before the mode switch, so
  `startAI` no longer re-renders the key field empty. A live browser session
  with a real DeepSeek key took the free gear, examined the Atrium plaque and
  walked north to the Corridor with no Brain error. World unchanged: 181 rooms /
  15 zones / 20 quests / 90 mobiles / 214 objects (MB-281/282);
- v0.91.54 (The Mistfall) adds a 14-room island reached by a bought ferry
  token: the dark wreck/hold/caves need a lantern, three identical hold rooms
  form a maze, the Salt Rose story quest sends the player through the wreck to
  the tide guardian and back to the lighthouse keeper, and the wayfarer's stone
  is a reusable teleport item. It also adds the 20-slot pack, the combat lock
  (movement is blocked while engaged; `flee` ends the fight and costs 10% XP),
  the "It is dark" default, and the agent's persistent NOTEBOOK plus SELF, PACK,
  COMBAT and SOCIAL prompt context. World 195 rooms / 16 zones / 21 quests / 95
  mobiles / 227 objects. The live walk completed the Salt Rose quest; a real
  DeepSeek session wrote and reused eight notes (MB-283/284/285);
- v0.91.55 (danger and groups) makes death cost **50% of current XP and one
  level**, PvE or PvP, and adds the deaths counter and win-condition prompt.
  It gates the Mistfall caves at level 4 and the grave reef/Tide Vault at level
  6, and adds the **Twin Door** (two players required) and Tide Vault crown.
  Night Market cutpurses can **hide**, leaving room descriptions, the actor list
  and `who` until they move or act; `detect` reveals them, and NPC aggression
  ignores them. Adds the Completionist persona. World 197 rooms / 16 zones / 21
  quests / 95 mobiles / 228 objects. A two-client live session hid, revealed by
  speaking, opened the Twin Door with one hidden partner and took the crown.
  Gate covers the death penalty, level gates, twin door, hide visibility and
  prompt (MB-286/287/288);
- v0.91.109 (federation operator) adds `tools/federation.mjs`: `--status`
  lists accounts with a federation marker and the receipt count, `--receipts`
  lists the journal, and `--clear <prism> --confirm` removes an outgoing
  marker, returns federation-held items to the start room and writes the state
  atomically with the normal backup. It refuses without `--confirm` and never
  contacts the peer. `runtime/federation-operator.test.mjs` covers the pending
  view, clear/restore and corrupt receipt lines. World unchanged at 254 rooms /
  17 zones / 25 quests / 114 mobiles / 270 objects (MB-400);
- v0.91.108 (nested skill policy) lets a child region inherit its parent's
  recognised skills and narrow them. `MUD_REGION_PARENT_SKILLS` is a static
  JSON list; the effective set is its intersection with the child's
  `MUD_REGION_ALLOWED_SKILLS`, so a child cannot widen the parent set and no
  live parent approval is required. A malformed list refuses to start. The
  federation config test covers inheritance, narrowing and an invalid parent
  skill. World unchanged at 254 rooms / 17 zones / 25 quests / 114 mobiles /
  270 objects (MB-398);
- v0.91.107 (federated items and locker) lets carried items travel. At
  `travel` the source marks each carried object `federationHeld`, removing it
  from rooms and from the leave drop; the signed claim carries the item
  snapshots and their origin ids. The destination verifies every item against
  the acquisition history and places it in an owner-only **federation locker**
  in The Atrium. `open`, `take ... from` and `put ... in` refuse anyone but the
  owner. A transferred item gets a `federation-<hash>` id at the destination
  and keeps its origin id, so a world object with the same id does not collide.
  On return, carried items transfer back the same way; items left in a locker
  stay there. The area reset skips lockers and federation-held items. The
  two-region test takes a cloak east, opens the locker, takes and wears it,
  returns west, and finds it in the west locker; a second character is refused
  at the east locker; item ids remain unique on both sides. World unchanged at
  254 rooms / 17 zones / 25 quests / 114 mobiles (110 alive) / 270 objects
  (MB-396);
- v0.91.106 (federated history and receipts) adds the acquisition chain and the
  durable transfer journal. A character carries a hash-chained history of XP,
  quest and skill grants; the source includes it in the signed claim and the
  destination verifies the chain and checks that every completed quest and
  known skill appears in it. A pre-ledger character gets one explicit `base`
  migration entry at its first transfer, not acquisition proof. Every accepted
  transfer is appended with fsync to `STATE_FILE.receipts.jsonl`, independent
  of the bounded recent list in the state; an idempotent retry is accepted
  while the transfer is active, a receipted transfer after the character moved
  on is refused, and a changed payload under the same id is a conflict. A
  corrupt journal refuses to start. `runtime/history.test.mjs` covers the
  chain, tampering, coverage and the base migration;
  `runtime/federation-receipts.test.mjs` covers append, reload, conflict and
  corruption; the two-region federation test checks the history head. World
  unchanged at 254 rooms / 17 zones / 25 quests / 114 mobiles / 270 objects
  (MB-394);
- v0.91.105 (offline outbox) adds server-authoritative command continuity. A
  Prism character's commands typed while the socket is down are queued in
  `localStorage` (max 200), replayed after the automatic Prism resume, and sent
  as `@<seq> <command>`. The server stores `commandSeq` in the character
  identity, acknowledges a replay without executing it, and sends the
  acknowledgement only after the tick's atomic state save, so the effects and
  the sequence are one write. Queued commands bypass the human 250 ms input
  interval; the queue cap bounds the burst. There is no client-side world
  simulation: one region remains the authority and the world does not advance
  while the client is offline. `runtime/offline-outbox.test.mjs` covers a first
  sequence, a duplicate, durability across restart and a new sequence;
  `runtime/session-reconnect.test.mjs` queues an inventory command through a
  server restart and confirms it replayed once. Gate runs both. World unchanged
  at 254 rooms / 17 zones / 25 quests / 114 mobiles / 270 objects (MB-392);
- v0.91.104 (exit and stall guards) fixes the blocked-direction loop all the
  models hit. A blocked command's coach repair is now sent even when the quest
  focus points at a different exit; previously the focus could override the
  repair and send the agent straight back. After 20 turns with no new room,
  quest or XP, every model drops the stuck objective and takes an offer or the
  frontier; the escape was previously only enabled for weak models. The
  600-turn Bonsai run on v0.91.103 ping-ponged between The Corridor and The
  Vault for 231 blocked commands (116 "no west exit", 114 "no south exit") and
  finished 5 quests / 454 XP / score 49. The 200-turn Bonsai run on this fix
  has 4 blocked commands and completes 9 quests in 26 rooms for 722 XP at level
  4, with 3 kills, 0 deaths, 1 flee and score 1204. Gate covers the coach-repair
  precedence and the 20-turn stall escape. World unchanged at 254 rooms / 17
  zones / 25 quests / 114 mobiles / 270 objects (MB-390);
- v0.91.103 (sellable loot) stops the shop recovery loop. A 600-turn Bonsai
  run spent 413 turns at The Storeroom trying to `sell a curled scroll`; the
  scroll is a quest item and the shop refused it every time, while the planner
  recomputed the same highest-value loot. Inventory items now carry `id`,
  `quest` and `sellable`, and the shop focus only offers sellable items with a
  real value. A low-HP agent with no coins will sell its spoon, not the quest
  scroll, or move on to free food when there is nothing sellable. The 600-turn
  run before the fix completed 6 quests / 22 rooms / 526 XP / score 859 with 413
  failed sales; the 200-turn route+gear run remains 9 quests / 32 rooms / 713
  XP / score 1246. Gate covers the quest-item exclusion. World unchanged at 254
  rooms / 17 zones / 25 quests / 114 mobiles / 270 objects (MB-388);
- v0.91.102 (route and gear) forces navigation. Once a quest or offer is
  chosen, the next compass step is sent immediately; the model still chooses
  which quest to accept, which objective to pursue and what action to take
  there. A stuck quest route also outranks a loop-break exit when the room has
  been visited three times. The planner gains a gear focus: it buys an
  affordable better weapon or armour at the counter, routes to The Smithy for a
  short sword when the current weapon is weak and it has 14 coins, and still
  lets recovery and free room gear come first. The scorecard logs focus kind,
  label, forced/own-plan every ten turns. A 200-turn Bonsai 2.5 27B run with
  the loop fix alone scored 707 with 5 quests / 22 rooms / 300→420 XP; with
  route and gear it completed 9 quests in 32 rooms for 713 XP at level 4, with
  3 kills, 0 deaths, 1 flee and score 1246. It bought 3 items, sold 1, and
  completed The Vault Guardian and The High Walk. Gate covers forced quest and
  offer routes, the stuck-route override, the smithy route, the affordable
  weapon purchase, the poor purchase and the shop-gear guard. World unchanged
  at 254 rooms / 17 zones / 25 quests / 114 mobiles / 270 objects (MB-386);
- v0.91.101 (loop-break precedence) lets the loop guard win. The guard ran before
  the focus step, but `focusGuard` then overwrote its fresh exit with the same
  route candidate. Any agent that complied with the focus at one end of a
  two-room cycle reset the detour counter, so the forced step never arrived; a
  200-turn Bonsai run spent 196 turns on First Steps between Market Square and
  The Gilded Rat with 0 quests and 4 rooms. A loop-break command now skips the
  focus step for that turn, so the agent takes the fresh exit. On the fix the
  same 200-turn Bonsai seed completed First Steps, A Word in the Hall, Bread for
  the Shop, The True Word and A Curled Scroll: 5 quests, 22 rooms, 420 XP, 0
  deaths, 2 flees and score 707 (the stuck run scored 181). It accepted The
  Vault Guardian and ended with it active, 0 kills, still wielding a practice
  sword. Gate covers a loop-break command outranking a forced focus step. World
  unchanged at 254 rooms / 17 zones / 25 quests / 114 mobiles / 270 objects
  (MB-384);
- v0.91.100 (memory tag punctuation) accepts `[person: the innkeeper]` and a
  nested `[place] [person: a market woman]` as well as the pipe form, so the
  colon tags the second qwen run invented are no longer stored as `other`. The
  prompt still asks for one discrete tag. Gate covers pipe, colon and nested
  tags. The second qwen2.5:3b 120-turn run on v0.91.99 completed First Steps, A
  Word in the Hall and Bread for the Shop (3 quests, 14 rooms, 400 XP, 0 deaths,
  0 flees), wrote 105 notes and 119 lessons (16 notes and 20 lessons kept; 9
  notes and 18 lessons reused), and joined the Mages' Guild; it still wrote
  colon tags, which this release parses. World unchanged at 254 rooms / 17
  zones / 25 quests / 114 mobiles / 270 objects (MB-382);
- v0.91.99 (memory tags and the guild shop) fixes what the first real qwen2.5:3b
  run exposed. Models copied the prompt's category list as a pipe tag, so notes
  arrived as `[place|The Gilded Rat]` or `[other] [resource|a folded note]`; the
  parser now accepts both forms and the prompt lists the tags separately
  (`[place]`, `[route]`, ...), so the category is no longer stored as syntax.
  The shop refusal said "price 10" when the player had 10 coins and the scroll
  cost 12; it now says "you have 10". When a quest needs a for-sale item the
  agent cannot afford, the planner offers to sell the lowest-value non-quest
  carried item before the buy, and an unaffordable buy is no longer forced, so
  the model can leave, earn coins or sell instead of looping at the counter.
  The qwen run completed First Steps and A Word in the Hall, joined the Mages'
  Guild, was offered The Guild's Ledger, wrote 113 notes and 118 lessons (16
  notes and 20 lessons kept; 10 notes and all 20 lessons reused), and then spent
  its last twelve turns on the 12-coin scroll with 10 coins. Gate covers pipe
  and nested note tags, the sale-before-buy order, the affordable buy, the
  unaffordable-buy guard and the shop refusal wording. World unchanged at 254
  rooms / 17 zones / 25 quests / 114 mobiles / 270 objects (MB-380);
- v0.91.98 (typed memory, agency and run telemetry) makes the Mind's notes and
  lessons typed. `NOTE:` and `LESSON:` entries carry a category tag, missing
  tags are inferred, and revised facts replace the stale entry instead of
  filling the list; `MIND:` groups them under `PLACE:`, `ROUTE:`, `DANGER:` and
  so on. A mobile whose name says `training` is never a winnable fight or a
  hunt, even when the agent's damage would finish 999 HP inside 20 rounds, so a
  high-level run flees the training dummy instead of spending its last turns
  there. When no quest or offer is reachable, a guild-less level-3+ agent routes
  to the known Mages' Guild and is offered `guild join mages`, which unlocks The
  Guild's Ledger; the step follows the same one-detour rule. A collect objective
  for a for-sale item now offers `buy` rather than a `take` the shop will
  refuse, which is how The Guild's Ledger obtains the spell scroll. The
  Spellwright's Shop is now a real shop, so its 12-coin scroll can actually be
  bought; before this the quest item had a price but no keeper to sell it. The system prompt gains a memory protocol: read the notes and lessons,
  write one durable note when something is learned, write one lesson after a
  failure, keep a short plan and reuse both next turn. `FOCUS` becomes advice
  rather than a cage: the model gets one informed detour per quest, hunt or
  preparation step and is told to explain it in `PLAN`, while recovery, pack
  making, equipping, taking, room actions, shops and every illegal or blocked
  command remain hard. Strict mode keeps the old immediate lock for
  comparison. `tools/agent-score.mjs` now writes per-turn NDJSON plus a run
  summary, a transparent composite score and `--seed`/`ruleset` ids, and
  `tools/agent-compare.mjs` ranks scorecards and warns when seeds or rule sets
  differ. The summary covers commands, rooms and zones, loops, quests and their
  timeline, XP sources, deaths and flees, combat, focus/forced/own-plan turns,
  typed note and lesson reuse, plan changes, latency and tokens. Gate covers
  note tagging and revision, grouping, the memory protocol, the one-detour
  agency rule, safety forcing and the stat totals. World unchanged at 254
  rooms / 17 zones / 25 quests / 114 mobiles / 270 objects. A four-turn stub run
  validated the telemetry pipeline: 4/4 commands sent, one merged note, two
  lessons, one zone, zero blocked, and XP sources that reconciled (MB-378);
- v0.91.97 (quest and pack priority) fixes the pack loops the 600-turn
  level-6 runs exposed. An active collect or deliver item on the floor now
  outranks room gear, so the light focus cannot retake the item the pack just
  dropped; `lamp oil` no longer matches the light pattern; a carried light
  suppresses another light take; and a full pack swaps only for an item worth
  more than the one it drops. Room objects expose their value. A target more
  than 20 rounds of the agent's damage away is not winnable, hunts do not route
  to it, the attack is rejected before it starts, and fleeing the training
  dummy costs no experience. Gate covers the quest take, lamp oil, carried
  light, same-value swap, better-weapon swap, dummy combat, dummy hunt, dummy
  attack and dummy flee. Evidence: v0.91.96's 600-turn run completed 12 quests at level 5 / 1316 XP / 39 rooms / 0 deaths but spent 345 turns at The Drowned Library cycling a cold candle;
  the run on the quest-priority fix completed 13 quests at level 5 / 1466 XP / 40 rooms / 0 deaths but spent 327 turns at The Wardstone Heart cycling a flask of lamp oil; the light and value run completed 13 quests at level 5 / 1883 XP / 92 rooms / 0 deaths, then ended on the 999-HP training dummy in The Training Yard; the level-gated run completed 13 quests at level 5 / 1814 XP / 82 rooms / 0 deaths, then spent 92 turns alternating between the west and down level-gated exits at The Graveyard; the death run completed 12 quests at level 3 / 382 XP / 107 rooms / 1 deaths, after a red gate guard killed it at low HP; the HP-guard run completed 12 quests at level 4 / 420 XP / 110 rooms / 0 deaths, after the 60% HP guard and the 10% flee tax; the food-first run completed 13 quests at level 5 / 922 XP / 104 rooms / 0 deaths, before the flee cap; the flee-cap run completed 13 quests at level 5 / 1615 XP / 84 rooms / 0 deaths, ending at 4/40 HP without food money;
  the sell run completed 12 quests at level 4 / 1138 XP / 108 rooms / 0 deaths. The best run remains 1883 XP at level 5 with
  13 quests. World is 254 rooms / 17 zones / 25 quests / 114
  mobiles / 270 objects (MB-377);
- v0.91.96 (frontier doors, pack and the level-6 bridge) closes the remaining
  frontier and pack loops. Explore uses a room action when the frontier is
  behind an unavailable secret exit, takes special lights, refuses a move that
  increases the distance to the target, and forgets a level-gated edge after a
  "requires level" refusal. Recovery, collect, deliver and room-gear takes drop
  the lowest-value item when the pack is full, counting worn gear; star water is
  eaten, not drunk. The inn stocks extra stew and ale. Level 6 is 2,000 XP
  (was 3,000). Evidence: the best clean run remains v0.91.95 at 13 quests /
  level 5 / 1,651 XP. The new 450- and 600-turn runs exposed and fixed the
  pack-full sigil and tide-stone loops, the star-water drink loop, the
  level-gated Reliquary loop and the Cliff Path/Signal Room route loop, but no
  clean 600-turn run has reached level 6 yet; the next limit is the XP and
  flee economy. Gate reproducibility uses
  `ghcr.io/r4-laboratories/mudbench-sdk` (prismpm 0.4.0 / LexLean 0.4.0 /
  Lean 4.32.1), built by `.github/workflows/sdk-image.yml` and
  `.github/workflows/sdk-derived.yml` from the R4 v0.4.0 tree with the pinned
  Hologram oracle cache; the model and toolchains are unchanged. World is 254 rooms / 17 zones / 25 quests / 114
  mobiles / 270 objects (MB-374);
- v0.91.95 (sigils and the full pack) adds a pack focus: when a take or collect
  would exceed the 20-item pack, the agent drops the lowest-value carried item
  that no active quest needs, then takes the quest item. Gate covers the
  full-pack drop, the take after making room and the immediate pack step. A
  450-turn DeepSeek run completed **13 quests**, including **Three Parts of a
  Sigil** at turn 280 (accepted at 259), at **level 5 / 1651 XP**, with 0
  deaths, 48 rooms and 9 attacks. The Drowned Ledger completed at 135 and The
  Salt Rose at 208. The run then looped exploring The Quiet Door and The Last
  Lantern; that frontier oscillation is the next exploration limit. World
  unchanged at 254 rooms / 17 zones / 25 quests / 114 mobiles / 263 objects
  (MB-372);
- v0.91.94 (the level-5 chain) makes The Drowned Ledger executable. Preparation
  can now take a key and use it on a room action: the quest takes the warden's
  ward key, unlocks the Deep Door, and the ordinary route reaches the Drowned
  Library. The planner also takes the tide-stone before routing to the
  lighthouse, ignores shop gear on the floor, and remembers free food so a
  recovery does not alternate between an empty inn and an empty Cell. The
  level-5 threshold moves from 1,500 to 1,300 XP, because a character with the
  twelve early quests sat at 1,282-1,316 with no level-5 quest to accept. A
  300-turn DeepSeek run reached **level 5 / 1,308 XP** with **12 completed
  quests**, 0 deaths and 49 rooms, and accepted **Three Parts of a Sigil** at
  the Mages' Guild on turn 293. The ledger completed at 139 and The Salt Rose at
  214. The level-6 threshold remains 3,000. World unchanged at 254 rooms / 17
  zones / 25 quests / 114 mobiles / 263 objects (MB-370);
- v0.91.93 (larger PvP sample) records 140 live random-tick matches: 60 level-5
  mirror, 40 level-10 mirror and 40 level-10 dawn/ember with swapped kits. Hit
  rates are 48.50%, 42.96% and 43.29%, matching `57 - armour`; average damage is
  5.52, 10.33 and 10.34. Win rates are near even (29/31, 22/18, 20/20), so the
  earlier level-5 pvp-b and level-10 pvp-a leans are sampling noise. Zero
  failures, every match ended in a death, and no balance value changed. The PvP
  report summary now divides average winner HP by matches and maximum HP. The
  federation test remains 3/3 and the automated accessibility audit passes.
  Claim MB-368;
- v0.91.92 (id-aware route graph) keys the route graph by room identity, not
  only by name. Unique rooms keep their name; duplicate names use `name#id`
  (The Hold#185, The High Walk#40, The Vault#4). The server sends room and exit
  keys, the llms table seeds by id, memory stores keys with display names, and
  quest objectives carry roomKey, npcRoomKey and objectRoomKey. The prompt still
  shows display names. The Salt Rose no longer needs its manual hold-route hint:
  the ordinary path finds The Wreck → The Hold#185 → The Hold#186 → The
  Hold#187 → The Captain's Cabin, and the return route to the guardian.
  Evidence: a 300-turn DeepSeek run completed **11 quests**, including What the
  Mirror Keeps and The Salt Rose, at level 4 / **1164 XP**, with 0 deaths, 41
  rooms and 7 attacks. The Salt Rose completed at turn 174, fifteen turns earlier
  than the manual route; the agent fled only the warden once (-117 XP). The
  Drowned Ledger remains active. Gate covers duplicate-name seeding, keyed
  memory, duplicate objective routing, prompt display and every prior check.
  World unchanged at 254 rooms / 17 zones / 25 quests / 114 mobiles / 263
  objects (MB-366);
- v0.91.91 (quest preparation) lets a quest carry ordered preparation steps the
  planner runs before its objectives: buy an item, light a light source, search
  a room for a secret way, use a room action, or follow a manual route. The
  Mirror quest searches the High Walk through The Aviary and takes the hidden
  stair; The Salt Rose buys the ferry token and food, boards at the Harbor Quay,
  follows the hold order north/west/west/south, and returns by
  north/east/east/south/east/east. Preparation reads shop stock and coins, skips
  optional steps it cannot complete, never detours for an optional item, and
  never leaves a zone that still holds an active objective to find food. Room
  objects now expose damage, armour and slot, so a better weapon or shield on
  the floor is taken; the equip and take focuses take their step immediately.
  Evidence: a 300-turn DeepSeek run completed **11 quests**, including What the
  Mirror Keeps and The Salt Rose, at level 4 / **1057 XP**, with 0 deaths, 30
  rooms and 4 attacks. It fled the tide guardian once for 84 XP, returned, took
  the tide-stone and delivered. The previous best was 10 completed quests.
  World unchanged at 254 rooms / 17 zones / 25 quests / 114 mobiles / 263
  objects (MB-364);
- v0.91.90 (recovery) adds a `recover` focus for the gap between fights. When
  HP is below 60% and no enemy is engaged, the agent eats carried food (never an
  object an active collect or deliver objective still needs), or buys the
  cheapest food actually for sale at The Gilded Rat when it has at least 3
  coins, or takes the free bread in The Cell. The shop check reads the room's
  for-sale list, so an empty shop sends the agent to the next source instead of
  repeating `buy`. Recovery takes its route step immediately and resumes the
  quest once HP is back above the line. Evidence: a 200-turn DeepSeek run
  reached **level 4 / 811 XP** with **9 completed quests and 2 active level-4
  quests** (What the Mirror Keeps and The Salt Rose) in 46 rooms, 0 deaths and 4
  attacks. After a red gate guard fight it routed from The Iron Gate to The
  Gilded Rat, bought stew for 10 coins, ate, healed and resumed; it did not flee
  or loop on an empty shop. The previous best was level 4 / 790 XP. Gate covers
  carried food, the inn, free bread, an empty shop, quest-object protection,
  non-quest food preference, the healthy no-recover case and the immediate
  recovery step. World unchanged at 254 rooms / 17 zones / 25 quests / 114
  mobiles / 263 objects (MB-362);
- v0.91.89 (quest targets, combat judgment and the level-4 bridge) makes a
  quest kill target follow the mobile's live room instead of its home room; the
  planner follows a moved target and searches or waits when it is at the
  target's room but the mobile has stepped out. The roof rat is now a sentinel
  and can no longer take refuge in the Shrine or Chancel, where attacks are
  refused. Combat focus refuses movement out of a fight, waits instead of
  fleeing a winnable fight, and keeps flee only when the fight is unsafe. The
  agent remembers aggressive mobiles with level, HP and damage, hunts only
  mobiles its current HP, damage and armour can beat when no quest is reachable,
  and forgets a room once it is clear. The level-3 High Walk quest now pays 100
  XP (was 60), bridging the 700-XP level-4 threshold. Evidence: a 200-turn
  DeepSeek run reached **level 4 / 790 XP** with **9 completed quests and 2
  active level-4 quests** (What the Mirror Keeps and The Salt Rose) in 41 rooms,
  with 0 deaths and 9 attacks; it fled a red kennel hound twice and still
  leveled. The previous best was level 3 / 640 XP. Gate covers live-target
  routing, search/wait, the sentinel roof rat, combat movement and flee
  judgment, safe and unsafe hunts, stale hunt removal and the 100-XP bridge.
  World unchanged at 254 rooms / 17 zones / 25 quests / 114 mobiles / 263
  objects (MB-360);
- v0.91.88 (quest commitment) makes an accepted quest the plan until it is
  completed. A reachable active objective now outranks every new offer, the
  planner keeps the committed quest across equipment and combat turns, and a
  completed quest releases it. A quest route or a route to a quest giver takes
  its first concrete step immediately; exploration keeps the two-detour lock, so
  this is not the strict-focus experiment. The core also stores the exits of the
  room where a command was issued instead of the room it moved into, which had
  been overwriting the seeded route graph; room-giver quests such as the shrine
  now resolve a giver room, and `bow` no longer matches `bowl`. Evidence: a
  200-turn DeepSeek run completed **9 quests** in 54 rooms with 0 deaths and 640
  XP, completing The True Word at turn 42; an 80-turn run with the word as its
  goal completed **8 quests** and the word at turn 42. The previous best was 5
  quests in 56 rooms. Gate covers the committed quest, its release on
  completion, the immediate quest/offer step, lax exploration, command-room
  exits, room-giver offers, the bowl/bow split and a collect route. World
  unchanged at 254 rooms / 17 zones / 25 quests / 114 mobiles / 263 objects
  (MB-358);
- v0.91.87 (answer clue scoring) stops an unknown answer objective from being
  discarded as unanswerable. If the Mind has no word yet, the objective now
  scores 4 when its clue room has a known route; the visit to that clue room
  scores 6 when the same quest has an answer objective. Gate covers both. A
  focused 80-turn DeepSeek run and a later 200-turn run did not complete The
  True Word: the model accepted other quests or explored elsewhere, so this is a
  planner correctness fix, not a demonstrated model gain. World unchanged at
  254 rooms / 17 zones / 25 quests / 114 mobiles / 263 objects (MB-356);
- v0.91.86 (unified harness evidence) records the first full 200-turn
  DeepSeek run on the single profile and shared controller. It visited **56
  rooms**, completed **5 quests**, produced 200 plans / 200 lessons, had 9
  blocked attempts, 1 attack and 0 deaths, finishing at level 3 / 463 XP with a
  practice sword and grey cloak. The run reached the Arcanum's upper halls, the
  Salt Stairs, the Moonlit Gate, the Memory Garden and the Root Road, and spent
  only 13 turns in the Atrium. This is the best recorded DeepSeek reach so far
  and shows no regression from the profile/core consolidation. World unchanged
  at 254 rooms / 17 zones / 25 quests / 114 mobiles / 263 objects (MB-354);
- v0.91.85 (CLI on the shared core) rebases `runtime/agent.mjs` onto
  `runtime/web/agent-core.mjs`. The CLI keeps only its WebSocket transport and
  optional OpenCode JSON adapter; prompt construction, memory/Mind, planner,
  coach, fallback, focus lock and transcript are the shared core. The browser
  and `tools/agent-score.mjs` already use it. A headless Chrome smoke sent three
  commands through the browser UI (north, south, east); a CLI smoke sent four
  commands through `runtime/agent.mjs` (north, south, east, look). Both used a
  mock provider. The old `AGENT_OBJECTIVES`/`AGENT_WAYPOINTS` values now feed the
  shared goal/planner rather than a second route engine. World unchanged at 254
  rooms / 17 zones / 25 quests / 114 mobiles / 263 objects (MB-352);
- v0.91.84 (browser on the shared core) moves the browser AI onto
  `runtime/web/agent-core.mjs`. The browser still owns its WebSocket, UI,
  history, telemetry and streaming shell, but the controller now owns the
  observation, memory/Mind update, progress and frontier arbitration, prompt
  construction, loop guard, coach, fallback, focus lock and transcript. The
  server serves `/agent-core.mjs`; Gate checks that the browser imports it and
  calls `beginTurn`/`decideTurn`. `tools/agent-score.mjs` already uses the same
  core. The legacy `runtime/agent.mjs` is marked as a separate single-file
  harness and remains the only old loop. A 10-turn DeepSeek core smoke sent 10
  commands with 10 plans / 10 lessons, visited 4 rooms and completed 1 quest.
  World unchanged at 254 rooms / 17 zones / 25 quests / 114 mobiles / 263
  objects (MB-350);
- v0.91.83 (shared agent core) extracts the turn controller into
  `runtime/web/agent-core.mjs`: `createAgentCore`, `beginTurn`, `decideTurn` and
  `recordTurn` now own the observation, memory/mind update, progress, focus,
  prompt construction, loop guard, coach, fallback and focus lock. The scorecard
  tool uses that core instead of its own copy of the loop. A 10-turn DeepSeek
  core smoke sent 10 commands, produced 10 plans / 10 lessons, visited 4 rooms
  and completed 1 quest. The browser still owns its WebSocket/UI loop; migrating
  it to the same core is the next structural step. World unchanged at 254 rooms
  / 17 zones / 25 quests / 114 mobiles / 263 objects (MB-348);
- v0.91.82 (one default profile) collapses the Bonsai and DeepSeek request
  profiles into `runtime/web/agent-profile.mjs`: 1200 output tokens, temperature
  0.3 and `reasoning_effort: medium` for every OpenAI-compatible provider. The
  Bonsai and DeepSeek branches are gone from `requestFor`; the default applies
  to Groq, DeepSeek, Bonsai, OpenAI and custom endpoints, while Ollama's native
  think flag and Anthropic's wire shape remain transport adapters.
  `tools/agent-score.mjs` now calls the same `requestFor` and `replyFrom` as the
  browser instead of duplicating provider branches. A 20-turn DeepSeek smoke
  completed 1 quest with 20 plans / 20 lessons and 0 deaths. The 4090 remains
  free for training; Bonsai was not rerun. World unchanged at 254 rooms / 17
  zones / 25 quests / 114 mobiles / 263 objects (MB-346);
- v0.91.81 (invalid-target guard) makes a repeated unreachable target fall back
  after three attempts, while a blocked command still falls back after two.
  A new `coachFallbackDue` helper is shared by the browser and
  `tools/agent-score.mjs`. On Bonsai 2.5 27B the guard removed the 74 failed
  `take a loaf of bread` attempts from the previous run: 200 turns visited **55
  rooms**, completed 1 quest, produced 183 plans / 176 lessons, had 6 blocked
  attempts, 1 death, and finished at level 2 / 138 XP. It is a room-reach and
  loop fix, not a quest-completion fix. World unchanged at 254 rooms / 17 zones
  / 25 quests / 114 mobiles / 263 objects (MB-344);
- v0.91.80 (Bonsai 2.5 on the 4090) adds a first-class **Bonsai 2.5 27B
  (local 4090)** provider preset and an OpenAI-compatible branch in
  `tools/agent-score.mjs`. The 5.9 GB ternary model runs on wick's 4090 through
  the PrismML llama.cpp fork with the MTP draft head, 32k context and one slot.
  With the GPU also running a training job at ~68% utilization, prefill measured
  ~485 tok/s and decode **~129 tok/s**, using about 10.4 GB of VRAM. A 200-turn
  scorecard visited **44 rooms**, completed **4 quests**, produced 175 plans /
  168 lessons, had 6 blocked attempts, 1 death, and finished at level 2 / 204
  XP; it reached the Moonwell, Moon Throne, Eclipse Stair, Mirror Vault and
  Salt Heart. A second 200-turn run with the training job idle visited 30 rooms
  and completed 1 quest, with 74 failed `take a loaf of bread` attempts in the
  Graveyard, so model quality still varies and repeated invalid targets remain
  a harness gap. The model server is separate from MUDBench and still holds no
  game-server key. Decode with the training job idle measured **198 tok/s**.
  World unchanged at 254 rooms / 17 zones / 25 quests / 114 mobiles / 263
  objects (MB-342);
- v0.91.79 (arbitration validation) adds a reusable local scorecard tool,
  `tools/agent-score.mjs`, and makes weak-plan arbitration opt-in. The qwen
  validation did not show a quest gain: the uncapped run visited 34 rooms with
  0 quests (35 `preferExplore` turns), and the 8-turn excursion cap visited 33
  rooms with 0 quests (48 `preferExplore` turns). The normal v0.91.76 qwen runs
  ranged 19–35 rooms and 0–5 quests. The browser now has a **Weak-plan
  arbitration** checkbox, off by default; the planner still supports
  `preferExplore` for experiments. The scorecard tool starts an isolated world
  and byte-accurate holo stub, drives the same Mind, planner, memory, coach and
  prompts, and writes JSON plus a transcript. World unchanged at 254 rooms / 17
  zones / 25 quests / 114 mobiles / 263 objects (MB-340);
- v0.91.78 (weak-model arbitration) stops a small model from repeating a
  stalled quest plan forever without forcing every move. For Ollama and model
  names containing qwen/tiny/small/3b/1.5b/0.5b/phi/gemma, the browser tracks
  whether the visit count, completed quests, XP or level has changed. After 12
  stalled turns, or 6 stalled turns with the same PLAN, the focus prefers the
  nearest unvisited frontier when the active objective is not in the current
  room; a nearby quest offer still wins. The normal two-detour lock applies, so
  the planner does not seize every turn. Gate covers the stalled-quest →
  frontier switch and the ordinary quest focus. The long qwen validation run
  was interrupted by the host restart, so this release claims the gate-level
  behavior only, not a model scorecard. World unchanged at 254 rooms / 17 zones
  / 25 quests / 114 mobiles / 263 objects (MB-338);
- v0.91.77 (strict focus experiment) adds an opt-in **Strict focus** checkbox
  that makes the planner route immediate instead of waiting for two detours.
  It is deliberately off by default: a 200-turn qwen2.5:3b run with strict focus
  visited 21 rooms, completed 0 quests and forced 68 moves, oscillating between
  the Gilded Rat and Market Square. The normal v0.91.76 qwen runs reached 19–35
  rooms and 0–5 quests with the same six-line contract. The checkbox is kept as
  an experiment for human testing, not as a default or a claimed improvement.
  World unchanged at 254 rooms / 17 zones / 25 quests / 114 mobiles / 263
  objects (MB-336);
- v0.91.76 (six-line contract) makes the user prompt ask for the same six
  labelled lines the system prompt requires: THOUGHT, PLAN, REPLY, NOTE,
  LESSON and COMMAND. The fast prompt had asked for four lines, so qwen
  followed it and produced no plans or lessons. The coach also prefers its
  specific repair (`say amber` → `answer amber`) before a generic focus/exit
  fallback. A DeepSeek 200-turn run visited **51 rooms**, completed 4 quests,
  produced 200 plans / 200 lessons, had 12 blocked attempts and 0 deaths at
  level 3 / 470 XP. Three qwen2.5:3b 200-turn runs after the change all produced
  200 plans / 200 lessons and only 1–5 blocked attempts; room reach ranged
  **19–35** and quests **0–5**, so the structured contract is fixed while
  weak-model route quality remains variable. World unchanged at 254 rooms / 17
  zones / 25 quests / 114 mobiles / 263 objects (MB-334);
- v0.91.75 (weak-model coaching) stops a weak model from spending its turn on
  the same blocked command. The browser and harness keep a per-command blocked
  count; after one retry the coach sends the next legal focus candidate, or a
  legal exit, instead of repeating `look` or the rejected command. The fallback
  skips passive actions (`battle`, `quests`, `map`, `inventory`, `look`) so it
  makes progress. The blocked counts reset when an AI session starts. A
  post-admission-wire DeepSeek 200-turn run visited **50 rooms**, completed 4
  quests, reached the Arcanum's upper halls and the Salt Caves, sent 191
  commands, had 9 blocked attempts and 0 deaths at level 3 / 400 XP. A qwen2.5:3b
  200-turn run visited **43 rooms**, completed 4 quests, reached the Hollow Fen
  and Moonlit Reach, sent 194 commands, had **6** blocked attempts (down from 91
  and 52 in earlier runs) and 0 deaths at level 3 / 498 XP. World unchanged at
  254 rooms / 17 zones / 25 quests / 114 mobiles / 263 objects (MB-332);
- v0.91.74 (admission wire) fixes movement into every room above 127. The
  hologram intent endpoint encodes the JSON payload as UTF-8, so a room id
  above 127 became two bytes and the seven-byte transition record was answered
  `invalid request`. The server now maps every numeric wire field into 0..127;
  for movement both `room` and `origin` use the same mapped value, which
  preserves the admitted equality, while transfer/speak ignore the room fields.
  This restores the new Atrium exits (252/253), the Arcanum above 127, the
  Mistfall, Deepdelve, Foundry, Monastery and Wreck rooms, and all other
  high-id rooms. A strict local holo stub walked Atrium → Cliff Walk → Harbor
  Quay → Cliff Walk → Atrium → Cellar Stair → Undercroft and spoke in the new
  room; the production holo answered admissible for the mapped 252/253 and 162
  records. Gate checks the seven-byte wire form for rooms 1, 126, 127, 128,
  162, 252, 253 and 254. World unchanged at 254 rooms / 17 zones / 25 quests /
  114 mobiles / 263 objects (MB-330);
- v0.91.73 (outer world and Wayfarer) opens the remaining chains. **The Sky
  Bridge** connects the High Walk to the Mages' Guild; a salt rift joins the
  Salt Caves and Moonlit Reach; a cracked stair joins the Ember Deep and the
  Drowned Foundry; and cliff/flooded passages join Mistfall, the Flooded
  Monastery and the Merry Dancer. Every zone now has at least two neighbouring
  zones, and the Gate enforces it. A **Wayfarer** track records one landmark in
  each of 16 outer zones in the character's `found` list (`wayfarer:<zone>`),
  exposes `wayfarer` and `score` counts, and grants the Wayfarer title when all
  16 are recorded; it is separate from the 25-quest budget and does not change
  the win condition. The frontier planner now removes a direction from its map
  when the room answers "no such exit", the coach repairs an invalid direction
  to a legal exit instead of `look`, and guild quests are no longer offered to
  characters outside the guild or below the rank. A final 200-turn DeepSeek run
  visited **52 rooms**, completed 3 quests, recorded 6/16 wayfarer landmarks,
  reached the Eclipse Stair and Mirror Vault, recorded 6/16 wayfarer landmarks,
  and took one death (level 3 / 300 XP to level 2 / 150 XP, then finished at
  level 2 / 213 XP). A 200-turn
  qwen2.5:3b run visited 19 rooms and completed 1 quest without the old Root
  Gate direction loop; weak-model command coaching remains the limit. World
  now 254 rooms / 17 zones / 25 quests / 114 mobiles / 263 objects (MB-328);
- v0.91.72 (open world and frontier) opens the map and makes exploration
  cumulative. Two new Temple rooms — **The Cliff Walk** (Atrium west to the
  Harbor Quay) and **The Cellar Stair** (Atrium down to the Undercroft) — join
  cross-links from the Shrine to the High Walk, the Grey Road to the Fen Gate,
  and the Docks to the Moonlit Gate. The Atrium is now a six-exit hub, and the
  Gate checks that the Harbor Quay is reachable without Market Square and the
  Docks without the King's Road. The explore focus now walks to the nearest
  **unvisited room on the seeded `/llms.txt` map**, not just the first exit;
  it is included in the focus lock, avoids stale directions and recent rooms,
  and the memory block prints `Rooms seen: N of 253` plus a `FRONTIER` line.
  The Mind now stores the model's `NOTE` lines and prints them back as `NOTES`
  (the browser notebook remains). A 120-turn DeepSeek run visited **34 rooms**
  and completed **4 quests** (First Steps, Bread, A Curled Scroll, The
  Apprentice's Charm), reached the Docks, Deep Forest, Grey Road, Moonlit Gate,
  Memory Garden and Root Archive, sent 120/120 commands, made 13 focus
  corrections and took 0 deaths at level 3 / 410 XP. A second 120-turn run
  visited 33 rooms, completed 3 quests, reached the Salt Caves and took 0
  deaths at level 3 / 414 XP. World now 253 rooms / 17 zones / 25 quests / 114
  mobiles / 263 objects (MB-326);
- v0.91.71 (federation protocol 2) replaces draft PR #11's password-transfer
  trust model. A region handoff now needs a Prism-signed
  `mudbenchmark/region-travel/1` grant for the destination origin plus a
  source-region Ed25519 attestation; no password, password hash or salt crosses
  the boundary, and a legacy password account is refused until claimed by a
  Prism id. The destination creates an account keyed by the Prism id, verifies
  the grant against the carried public records, checks the protocol, rules
  fingerprint and destination, and merges the previous local character record
  so guild, standing, components, titles, discovered details, ignores, memory
  and duel history survive a return. Carried items stay in the source region.
  Each region can disable skills, and `cast`, `train`, `study` and `recite` all
  consult the policy; `recite <scroll> on <target>` now parses the target after
  `on`. Transfer ids are replay-checked and bounded to 64; an uncertain
  handoff retries the same signed grant from the source. Federation mode
  checkpoints synchronously with rotation disabled and caps accounts at the
  lower of `MAX_ACCOUNTS` and `MUD_REGION_MAX_ACCOUNTS` (default 2,000):
  measured saves are 6 ms at 1,000 accounts, 8 ms at 2,000 and 22 ms at 10,000.
  The two-process test covers grant and region signatures, a Prism handoff,
  local-field return, skill filtering, replay and altered-grant refusal, legacy
  refusal, an outage retry and a process restart (3/3). Production is unaffected
  while the federation environment variables are unset. World unchanged: 251
  rooms / 17 zones / 25 quests / 114 mobiles / 263 objects (MB-324);
- v0.91.70 (player reports) fixes three live player bugs. Command lookup now
  lowercases verb names and aliases, so `takeFrom` is reachable after the
  parser lowercases input; the container branch accepts the `takeFrom` name as
  well as `take ... from ...`. The HUD refreshes any online actor whose HP,
  mana, effects, enemies or gear changed during the tick, so a ghoul's hit
  updates the health bar even though no player command ran. `inventory` now
  shows each item's worth and the half-price a shop pays, e.g. `a curled scroll
  [worth 5c; sells 2c]`. A live isolated-server smoke opened the chest, took the
  scroll with `takeFrom`, read the value in `inventory`, and observed the HUD
  state fall from 40 to 38 HP during automatic combat. World unchanged: 251
  rooms / 17 zones / 25 quests / 114 mobiles / 263 objects (MB-322);
- v0.91.69 (answer and fight proof) closes the answer loop and records model
  combat evidence. The `answer` command at the Shrine now advances the word
  quest instead of only printing acceptance; `answer <wrong>` is repaired to
  the known door word, and a known answer scores above a tied quest offer. The
  coach no longer treats a purse of coins as a loaf of bread (item matching now
  ignores `of`, `with`, `from` and `to` as well as articles). A focused
  DeepSeek run read the Vault door, walked to the Shrine, had `answer slate`
  blocked and repaired to `answer amber`, and completed The True Word (XP
  300 → 350). A focused boss run killed a training guardian from the model's
  own attack (XP 300 → 320), and a focused death run took the same character
  from level 3 / 300 XP to level 2 / 150 XP on its first death. A 120-turn
  DeepSeek run completed First Steps, Bread for the Shop and The Lighthouse
  Lens, visited 28 rooms, sent all 120 commands, produced 65 plans / 64 lessons,
  made 10 focus corrections and took no death. World unchanged: 251 rooms /
  17 zones / 25 quests / 114 mobiles / 263 objects. Gate covers the wrong
  answer, the stopword match, answer focus and every prior check (MB-319);
- v0.91.68 (answer and death) adds the answer/fact path: when the AI sees
  the Vault door word it stores it in the Mind, routes to the Shrine and offers
  `answer <word>`; `say <word>` at the Shrine is repaired to `answer`. Active
  objectives win ties with offers, and the focus lock refuses to force an exit
  the room does not have. A 100-turn DeepSeek run completed First Steps, Bread
  for the Shop and The Lighthouse Lens, visited 27 rooms, fought twice and took
  no death; a live death smoke took a level-3/300-XP character to level 2/150 XP
  with deaths 1 and recalculated max HP. World unchanged: 251 rooms / 17 zones /
  25 quests / 114 mobiles / 263 objects. Gate covers the answer word/coach,
  focus exit validation and every prior check (MB-317);
- v0.91.67 (objective lock) makes the focus planner compare active
  objectives and switch when one is unanswerable. It scores visit/kill/collect/
  deliver/talk objectives by whether the target is here or has a known route;
  an `answer` objective or a score of 1 falls through to a reachable quest
  offer. A bounded lock allows one detour; on the second unrelated command it
  takes the focus route/action. A 100-turn DeepSeek run against an isolated
  server completed **First Steps, Bread for the Shop, A Curled Scroll and The
  Lighthouse Lens**, held two active quests, visited 28 rooms, made 54 plans
  and lessons, and the lock corrected 7 loops. The 25-turn Deepdelve party run
  still turns the winch and reaches the surveyor. World unchanged: 251 rooms /
  17 zones / 25 quests / 114 mobiles / 263 objects. Gate covers objective
  scoring, quest switching, the lock and every prior check (MB-315);
- v0.91.66 (route and group focus) seeds the browser route graph from
  `/llms.txt` at AI start, so the planner can route to quest rooms it has never
  visited. It accepts data-driven room-action verbs (`turn winch`, `pump shaft`,
  `board cart`, `strike seam`) in pre-send validation instead of rejecting them
  as unknown commands. The combat menu no longer offers `battle` as a fight
  action (it only inspects), gear is offered only when it is an upgrade, and
  `group_actions` lets the planner form a party and use a ready group action.
  A 80-turn DeepSeek overworld run completed First Steps and explored 19 rooms;
  a 25-turn Deepdelve run formed a party with ann, turned the winch, descended
  and reached the surveyor and her notes. World unchanged: 251 rooms / 17 zones
  / 25 quests / 114 mobiles / 263 objects. Gate covers route seed, room-action
  validation, upgrade filtering, party focus, combat menu and every prior check
  (MB-313);
- v0.91.65 (focus planner) adds a model-independent planner in
  `runtime/web/planner.mjs`. The server now exposes structured quest objective
  details (kind, room, NPC, object, done), and the prompt gets a `FOCUS`,
  `ROUTE` and short `CANDIDATES` list. Priority is combat, equip carried gear,
  take room gear, the next unfinished quest objective, a quest offer, then
  exploration. The action menu is seeded with the focus candidates. A
  15-turn DeepSeek (`deepseek-flash`) run on an isolated server took and
  wielded the short sword, wore the grey cloak and leather jerkin, talked to
  the bard, sent a private `tell` to the player, accepted the `word` quest,
  went north and attacked the rat, then explored the Vault. No room, quest,
  item or mobile counts changed: 251 rooms / 17 zones / 25 quests / 114 mobiles
  / 263 objects. Gate covers planner priority, route, quest objectives and
  every prior check (MB-311);
- v0.91.64 (agent coach hardening) adds a `NEXT:` priority line (wield/wear,
  take room gear, next quest objective, or a quest offer), blocks two commands
  on one line or an item already carried (repairing to `wield`/`wear`), and
  remembers NPCs seen elsewhere so `tell <npc>` is refused even after leaving
  the room. The combat menu keeps only fight and help actions. A local 3B model
  run against an isolated server took and wielded the sword, wore cloak and
  jerkin, greeted the player, and used `talk` for an NPC; it still repeated
  commands, which the loop guard and coaches caught. World unchanged: 251
  rooms / 17 zones / 25 quests / 114 mobiles / 263 objects. Gate covers the new
  guards and every prior check; a real DeepSeek/Groq session remains the next
  evidence (MB-309);
- v0.91.63 (the agent mind) gives the browser AI a persistent structured mind
  instead of a longer transcript: identity, goal, `PLAN`/`LESSON`, the last
  twelve attempts with outcomes, derived lessons, the player/NPC social map,
  combat and gear state, and a stuck detector. A command coach redirects
  `say <npc>` and `tell <npc>` to `talk <npc>`, `talk <player>` to `tell`, and a
  repeat `attack` to a technique/battle/heal; a blocked command is not sent.
  The action menu drops attack while engaged and offers battle, techniques,
  food/drink, `cast mend`, `flee`, wield and wear. Engaged mobiles now hold
  their ground. The first 18 rooms have richer prose, with a Gate floor of 280
  characters, three ambient lines and two details. World unchanged: 251 rooms /
  17 zones / 25 quests / 114 mobiles / 263 objects. Gate covers the mind,
  coach, parser, combat menu, engaged-mobile hold, opening prose and every
  prior check. A real-provider run is the next behaviour evidence (MB-307);
- v0.91.62 (The Merry Dancer) adds a 12-room level 7/8/9 sunken wreck off the
  Docks. A free salvage skiff reaches the red buoy; the drowned deck has a party
  **capstan** that opens the cargo hatch, the galley holds the strongbox key,
  the strongroom holds the **tide-glass**, and the captain's cabin holds the
  log. The **drowned captain** (90 HP / 6 damage / 3 armour) guards the stern.
  Adds two wreck lanterns, a readable log, a keyed strongbox, the tide-glass,
  drowned coins and the repeatable **The Merry Dancer's Glass** quest
  (300 XP / 45 coins). Adds four mobiles, seven objects and two hidden ways;
  completion is now 25 quests and 25 hidden ways. World 251 rooms / 17 zones /
  25 quests / 114 mobiles / 263 objects. A two-client live session boarded the
  skiff, opened the capstan for both, used the key and strongbox, shared the
  captain's kill and completed the quest (MB-304/305);
- v0.91.61 (The Flooded Monastery) adds a 14-room level 8/9/10 story dungeon
  below the Grey Keep ossuary. A small iron key opens the banded sacristy chest,
  which holds the abbey clapper; a party of two with the clapper can pull the
  bell rope and open the secret stair to the abbot's cell. The site has ten dark
  rooms, two lanterns, a crypt, the drowned abbot (110 HP / 6 damage / 4 armour,
  shared kill credit), a silver bell relic and the repeatable **The Bell Below**
  quest (380 XP / 60 coins). Adds five mobiles, eight objects and one hidden way;
  completion is now 24 quests and 23 hidden ways. The quest table now rejects a
  quest that both collects and delivers the same object, because delivery
  consumes it. World 239 rooms / 16 zones / 24 quests / 110 mobiles / 256
  objects. A two-client live session used the key, chest, ledger and party bell,
  shared the abbot's kill and completed the quest (MB-301/302);
- v0.91.60 (zone consolidation) folds three small zone ids into their parents
  without moving a room: Harbor (4) into Town (14), the Undercroft (5) into the
  Lantern Quarter (11), and the Eclipse Court (6) into the Moonlit Reach (12).
  NPC wander zones follow the merge, so the docks, sewer and eclipse rooms stay
  populated. The world is now 225 rooms / **15 zones** / 23 quests / 105 mobiles
  / 248 objects; no room, quest, action, item or mobile changed. The Gate checks
  the 15-zone map, the room-to-zone assignment, the folded ids are gone and every
  prior check (MB-299/300);
- v0.91.59 (The Drowned Foundry) adds a 12-room level 9/10 party dungeon
  below the Deepdelve pool. A party **wheel** opens the drowned stair; the
  **valve**, **sluice**, **crane** and **bellows** each need two party members
  in the room, and a Night Market runner can **pick** the valve as a guild
  shortcut. The site has eight dark rooms, two lanterns, a foundry hammer, a
  heavy apron, a ledger, cold coins and a party-scale master
  (120 HP / 7 damage / 5 armour) with a shared-credit kill. Adds the repeatable
  **The Drowned Foundry** quest (420 XP / 70 coins), five mobiles, eight objects
  and five hidden ways. The default level table is aligned to the live ten-level
  cap, and the completion goal now counts 23 quests and 22 hidden ways. World
  225 rooms / 18 zones / 23 quests / 105 mobiles / 248 objects. A two-client
  live session turned the wheel, valve, sluice, crane and bellows for both
  members, shared the master's XP and kill credit, and completed the quest.
  Gate covers the map, level/dark gates, party actions, guild shortcut, quest
  and counts (MB-296/297);
- v0.91.58 (the win condition) records a completed run. A character beats
  MUDBench at **level 10, all 22 live quests and all 17 hidden ways**; the
  `completion` command (`goal`, `win`) and `score` show the tally, the agent
  prompt carries a `GOAL` line, and the first completion writes a permanent
  record with the tick and tally and awards the **Worldbreaker** title.
  Discovered hidden ways (`found`) and the completion record are now saved in
  the identity, so they survive death, reset, logout and restart; the record is
  never removed by a later level loss or new content. Moderator/immortal access
  is still not built. World unchanged: 213 rooms / 17 zones / 22 quests / 100
  mobiles / 240 objects. The Gate checks the tally edges, one-time record,
  title, checkpoint persistence and every prior check; a live client completed
  a prepared run, wore Worldbreaker, logged out and back in with the record,
  title and all 17 ways intact (MB-293/294);
- v0.91.57 (guardian tuning) lowers the Deepdelve guardian from 70 HP, 7
  damage and 4 armour to **55 HP, 5 damage and 3 armour**. A deterministic
  two-actor simulator of a level-8 pair with the mine pick lost to the 70/7/4
  build (both characters died with the guardian at 22 HP) and wins the 55/5/3
  build with about 35 HP each. No other world content changes; 213 rooms / 17
  zones / 22 quests / 100 mobiles / 240 objects;
- v0.91.56 (party and the Deepdelve) adds a real **party** (`party invite`,
  `accept`, `decline`, `leave`, `kick`, `disband`, `who`, up to six), shared 50% kill XP
  and quest kill credit for members in the same room, and a HUD refresh for
  party changes and shared progression. It adds the **Deepdelve**, a 16-room
  working mine off the graveyard: level 6/7/8 gates, dark tunnels, two lanterns
  and two canaries, a party **winch**, **pump**, **mine cart** and **sealed
  seam**, a **gas pocket** that burns without a canary, a **coracle** shortcut,
  a surveyor/captain/guardian story and the repeatable **Deepdelve** ore
  contract (320 XP / 50 coins). The agent prompt adds `PARTY`, `PARTY INVITE`
  and `GAS` context and party/gas rules. World 213 rooms / 17 zones / 22 quests
  / 100 mobiles / 240 objects. A two-client live session formed a party,
  opened the winch, cart and seam for both members, crossed the gas with both
  canaries, shared the guardian kill and 120 XP, completed the ore contract,
  and a level-6 character was refused at the level-7 winch room. Gate covers
  the mine map, party actions, shared XP/kill credit, gas and canary, and the
  live walk (MB-289/290);
- v0.63.3 (operator block) blocks the exact Prism ids that held pins at reset
  time, so a client that mints a new session cannot re-create a removed test
  identity (MB-90);
- a SHA with no green Gate run (`a78f57e`) refused before the tag was created;
- the timer pulled v0.34.0; v0.33.0 was deployed and verified (101 accounts,
  101 characters), then v0.34.0 restored;
- the timer now exits when the newest release is already on the box.

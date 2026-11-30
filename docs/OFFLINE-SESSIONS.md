# Offline sessions

Offline sessions are **server-authoritative command continuity**, not
client-side world simulation. One region remains the authority. While the
socket is down the world does not advance for that character; commands typed by
a Prism character are queued in the browser and replayed after the automatic
resume, in order, once.

## Why this model

A disconnected client cannot safely simulate combat, NPCs, resets or another
player's actions. Letting it try would create a second authority and a merge
problem with no honest conflict rule. Queueing commands keeps the single
authority and gives the player continuity: the command they typed is not lost,
and it is not applied twice.

Legacy password accounts do not auto-resume, so they are not queued. They see
the existing "not connected" message and must log in again.

## Protocol

- A Prism character's command typed while the socket is down is stored in
  `localStorage` as `{ seq, line }` under
  `mudbench-outbox:<account>:<character>`. The queue is capped at 200; the
  oldest entry is dropped with a visible warning.
- On reconnect the browser re-signs the Prism session, resumes the character,
  reads `self.command_seq` from `#state`, drops every queued entry at or below
  it, and sends the rest as `@<seq> <command>`.
- The server stores `commandSeq` in the character identity. A sequence at or
  below the stored value is acknowledged with `#ack <seq> already` and is not
  executed. A new sequence is applied, and the acknowledgement is sent only
  after the tick's state save. The command's effects and its sequence are in
  the same atomic write.
- If the process crashes before that write, both the effects and the sequence
  are lost; the client retries. If it crashes after the write and before the
  acknowledgement, the retry sees the stored sequence and is acknowledged
  without a second execution.
- Queued commands bypass the human 250 ms input interval. The queue cap and the
  ordered flush bound the burst.

## What is not included

- No client-side simulation, offline combat, NPC movement, resets or world
  divergence. A second authority would need a merge design; this model avoids
  it.
- No cross-region queue or merge. Federation transfers still require both
  regions and the player's Prism grant; the outbox is local to one region.
- Completed logout (`quit`), takeover and sign-out clear or leave the queue
  according to the character key; a queued command is never replayed onto a
  different character.

## Tests

`runtime/offline-outbox.test.mjs` covers a first sequence, a duplicate
sequence, a durable sequence across a restart and a new sequence.
`runtime/session-reconnect.test.mjs` queues `inventory` while the server is
down, restarts, waits for the automatic Prism resume, and confirms the queued
command replayed once. The Gate workflow runs both.

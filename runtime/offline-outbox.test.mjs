import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import WebSocket from "./node_modules/ws/index.js";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, label, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try {
      const value = await check();
      if (value) return value;
    } catch {}
    await wait(50);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function port() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const value = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return value;
}

function player(webPort) {
  const socket = new WebSocket(`ws://127.0.0.1:${webPort}/`);
  let text = "";
  let cursor = 0;
  let state = null;
  socket.on("message", (chunk) => {
    text += String(chunk);
    for (const match of String(chunk).matchAll(/#state (.*)\r?\n/g)) {
      try { state = JSON.parse(match[1]); } catch {}
    }
  });
  return {
    socket,
    text: () => text,
    state: () => state,
    send(line) { socket.send(`${line}\n`); },
    async expect(value, timeout = 15000) {
      try {
        await until(() => {
          const index = text.indexOf(value, cursor);
          if (index < 0) return false;
          cursor = index + value.length;
          return true;
        }, value, timeout);
      } catch {
        throw new Error(`timed out waiting for ${JSON.stringify(value)}; received ${JSON.stringify(text.slice(-2000))}`);
      }
    },
    close() { socket.close(); },
  };
}

test("offline command sequence is acknowledged, durable and replay-safe", { timeout: 60000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "mudbench-outbox-"));
  const webPort = await port();
  const telnetPort = await port();
  const children = new Set();
  t.after(async () => {
    for (const child of children) child.kill("SIGTERM");
    await Promise.all([...children].map((child) => new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else child.once("exit", resolve);
    })));
    await wait(250);
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  const start = () => {
    const child = spawn(process.execPath, ["server.mjs"], {
      cwd: new URL(".", import.meta.url),
      env: {
        ...process.env,
        WEB_PORT: String(webPort),
        TELNET_PORT: String(telnetPort),
        STATE_FILE: join(directory, "world.json"),
        IDENTITY_FILE: join(directory, "identities.json"),
        TRACE_FILE: join(directory, "trace.jsonl"),
        TELEMETRY_LOG: join(directory, "telemetry.jsonl"),
        COMMAND_INTERVAL_MS: "0",
      },
      stdio: "ignore",
    });
    children.add(child);
    child.once("exit", () => children.delete(child));
    return child;
  };
  const ready = () => until(async () => (await fetch(`http://127.0.0.1:${webPort}/`)).ok, "server");
  let server = start();
  await ready();

  let p = player(webPort);
  await p.expect("Welcome to MUDBench.");
  p.send("register alice secret123");
  await p.expect("[The Atrium]");

  p.send("@1 take a grey cloak");
  await p.expect("#ack 1");
  p.send("@1 take a grey cloak");
  await p.expect("#ack 1 already");
  p.send("inventory");
  await p.expect("grey cloak");
  assert.equal((p.text().match(/grey cloak/g) ?? []).length >= 2, true, "the replay duplicated the take");
  p.send("@2 look");
  await p.expect("#ack 2");
  p.close();

  server.kill("SIGTERM");
  await new Promise((resolve) => server.once("exit", resolve));
  server = start();
  await ready();

  p = player(webPort);
  await p.expect("Welcome to MUDBench.");
  p.send("login alice secret123");
  await p.expect("[The Atrium]");
  await until(() => p.state()?.self?.command_seq === 2, "durable command_seq");
  p.send("@2 look");
  await p.expect("#ack 2 already");
  p.send("@3 look");
  await p.expect("#ack 3");
  p.close();
  server.kill("SIGTERM");
});

// Every channel's chat goes out over Joystick's REST API with that channel's own token (see restChat).
import { expect, test } from "bun:test";
import { restChat } from "../../src/runtime/send";
import { createLogger, type LogLevel } from "../../src/telemetry/log";

const capture = () => {
  const lines: Record<string, unknown>[] = [];
  return { lines, logger: createLogger("b", {}, (_l: LogLevel, line: string) => void lines.push(JSON.parse(line)), undefined, "debug") };
};

test("chat posts to /chat/messages and a whisper to /chat/whispers, for the message's own channel", async () => {
  const calls: unknown[][] = [];
  const { logger } = capture();
  const post = restChat(() => (async (...args: unknown[]) => (calls.push(args), { sent: true })) as any, logger);
  post("chA", { kind: "tip", text: "thanks" });
  post("chB", { kind: "whisper", text: "your link", to: "kat" });
  await Bun.sleep(5);
  expect(calls).toEqual([
    ["chA", "POST", "/chat/messages", { text: "thanks" }],
    ["chB", "POST", "/chat/whispers", { username: "kat", text: "your link" }],
  ]);
});

test("a message Joystick refuses or that fails is said as lost, by kind and reason, never by text or recipient", async () => {
  const { lines, logger } = capture();
  restChat(() => (async () => ({ sent: false })) as any, logger)("chA", { kind: "command", text: "secret words" });
  restChat(() => (async () => { throw new Error("Joystick API POST /chat failed: 422 (chat)"); }) as any, logger)("chB", { kind: "whisper", text: "k=abc", to: "kat" });
  await Bun.sleep(5);
  expect(lines.map((l) => [l.level, l.event, l.channel, l.kind, l.reason])).toEqual([
    ["warn", "send.message_lost", "chA", "command", "refused"],
    ["warn", "send.message_lost", "chB", "whisper", "failed"],
  ]);
  expect(JSON.stringify(lines)).not.toContain("secret words");
  expect(JSON.stringify(lines)).not.toContain("k=abc");
  expect(JSON.stringify(lines)).not.toContain("kat");
});

test("how Joystick says it posted chat (send_mode) is said once per value", async () => {
  const { lines, logger } = capture();
  const post = restChat(() => (async () => ({ sent: true, send_mode: "bot" })) as any, logger);
  post("chA", { kind: "tip", text: "a" });
  post("chA", { kind: "tip", text: "b" });
  await Bun.sleep(5);
  expect(lines.filter((l) => l.event === "send.mode_received").map((l) => l.send_mode)).toEqual(["bot"]);
});

// Stands in for `pi -p` in headless subagent tests. The task file's last line picks the behavior:
// HANG <file> starts a grandchild, writes both pids, one per line, and never exits.
// MEET <mine> <theirs> creates <mine>, waits until <theirs> exists, then finishes. FAIL exits 3.
// REPLY <file> finishes with that file's text as its reply.
// A `START_AFTER <ms>` line before it holds the child that long first, as a loaded Mac's slow start does.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const flag = (name) => { const index = args.indexOf(name); return index === -1 ? undefined : args[index + 1]; };
const sessionFile = flag("--session");
const taskArg = args.at(-1) ?? "";
const task = taskArg.startsWith("@") ? readFileSync(taskArg.slice(1), "utf8") : taskArg;
await new Promise((resolve) => setTimeout(resolve, Number(/^START_AFTER (\d+)$/m.exec(task)?.[1] ?? 0)));
const [verb, ...rest] = task.trim().split("\n").filter((line) => line.trim() && !line.startsWith("Your FINAL")).at(-1).trim().split(" ");

if (verb === "HANG") {
  const grandchild = spawn("sleep", ["600"], { stdio: "ignore" });
  // Rename, so a reader never sees half the file.
  writeFileSync(`${rest[0]}.tmp`, `${process.pid}\n${grandchild.pid}\n`);
  renameSync(`${rest[0]}.tmp`, rest[0]);
  setInterval(() => {}, 1000);
} else if (verb === "FAIL") {
  process.stderr.write("child exploded\n");
  process.exit(3);
} else {
  if (verb === "MEET") {
    writeFileSync(rest[0], "");
    while (!existsSync(rest[1])) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const model = (flag("--model") ?? "fixture/model").replace(/:[a-z]+$/, "");
  const capture = JSON.stringify({ args, cwd: process.cwd(), denied: process.env.PI_DENY_TOOLS, autoExit: process.env.PI_SUBAGENT_AUTO_EXIT, pid: process.pid });
  const reply = verb === "REPLY" ? readFileSync(rest[0], "utf8") : `done ${capture}`;
  const lines = [
    { type: "session", version: 3, id: "child-session-id", cwd: process.cwd() },
    { type: "message", id: "m1", message: { role: "assistant", provider: model.split("/")[0], model: model.split("/")[1], content: [{ type: "text", text: reply }] } },
  ];
  writeFileSync(sessionFile, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
}

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Check } from "typebox/value";
import interactiveSubagents, * as subagentsModule from "../pi-extension/subagents/index.ts";
import { isMuxAvailable } from "../pi-extension/subagents/cmux.ts";
import { spawnHeadless, waitForHeadlessExit } from "../pi-extension/subagents/headless.ts";
import { createStatusState } from "../pi-extension/subagents/status.ts";
import { findLastAssistantMessage, getNewEntries } from "../pi-extension/subagents/session.ts";
import { EVIDENCE_INSTRUCTION, withEvidenceNotice } from "../pi-extension/subagents/evidence.ts";

const SPAWNING_TOOLS = ["subagent", "subagent_interrupt", "subagent_resume", "subagents_list"];
const CHILD_ENV = ["PI_SUBAGENT_NAME", "PI_DENY_TOOLS"] as const;
const saved = Object.fromEntries(CHILD_ENV.map((name) => [name, process.env[name]]));
/** Kept before any test mocks timers. */
const realSetTimeout = globalThis.setTimeout;

function fakePi() {
  const tools: string[] = [];
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
  const api = {
    on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerTool: (tool: { name: string }) => tools.push(tool.name),
    registerCommand() {},
    registerMessageRenderer() {},
    registerShortcut() {},
    sendUserMessage() {},
    sendMessage() {},
    getAllTools: () => [],
  };
  return { api: api as any, tools, handlers };
}

/** Load the subagents extension the way Pi loads the package in a process with this env. */
function toolsWith(env: Partial<Record<(typeof CHILD_ENV)[number], string>>) {
  for (const name of CHILD_ENV) delete process.env[name];
  Object.assign(process.env, env);
  const pi = fakePi();
  interactiveSubagents(pi.api);
  return pi;
}

afterEach(() => {
  for (const name of CHILD_ENV) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

describe("delegation tools in pstack-pi processes", () => {
  it("gives the root every delegation tool", () => {
    const { tools } = toolsWith({});
    for (const tool of SPAWNING_TOOLS) assert.ok(tools.includes(tool), tool);
  });

  it("gives a child that denies them none, and does no UI work there", async () => {
    const { tools, handlers } = toolsWith({ PI_DENY_TOOLS: SPAWNING_TOOLS.join(",") });
    for (const tool of SPAWNING_TOOLS) assert.ok(!tools.includes(tool), tool);

    const uiCalls: string[] = [];
    const ui = new Proxy({}, { get: (_target, name) => () => uiCalls.push(String(name)) });
    for (const handler of handlers.get("session_start") ?? []) await handler({ type: "session_start" }, { ui, hasUI: false });
    assert.deepEqual(uiCalls, []);
  });

  it("gives an interactive child neither unless its agent says spawning: true", () => {
    const denied = toolsWith({ PI_SUBAGENT_NAME: "Scout", PI_DENY_TOOLS: SPAWNING_TOOLS.join(",") }).tools;
    for (const tool of SPAWNING_TOOLS) assert.ok(!denied.includes(tool), tool);

    const spawning = toolsWith({ PI_SUBAGENT_NAME: "Planner" }).tools;
    for (const tool of SPAWNING_TOOLS) assert.ok(spawning.includes(tool), tool);
  });
});

describe("subagent role and model", () => {
  const api = () => (subagentsModule as any).__test__;
  const parent = { provider: "parent", id: "model" };
  let dir: string;
  const savedDir = process.env.PI_CODING_AGENT_DIR;
  afterEach(() => {
    if (savedDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedDir;
  });

  it("resolves explicit model, call role, agent role, agent model, then the parent model", async () => {
    dir = mkdtempSync(join(tmpdir(), "subagent-role-"));
    mkdirSync(join(dir, "pstack-pi"));
    writeFileSync(join(dir, "pstack-pi", "models.json"), JSON.stringify({ version: 1, roles: { review: "role/review:xhigh", scout: "role/scout" } }));
    process.env.PI_CODING_AGENT_DIR = dir;
    const resolve = (params: object, defs: object | null) => api().resolvePiChildModel(params, defs, parent);
    assert.equal(await resolve({ model: "x/explicit", role: "scout" }, { role: "review" }), "x/explicit");
    assert.equal(await resolve({ role: "scout" }, { role: "review" }), "role/scout");
    assert.equal(await resolve({}, { role: "review", model: "a/b" }), "role/review:xhigh");
    assert.equal(await resolve({}, { role: "judgment", model: "a/b" }), "a/b");
    assert.equal(await resolve({}, { role: "judgment" }), "parent/model");
    assert.equal(await resolve({}, null), "parent/model");
  });

  it("builds the child's --model argv from a configured role, the parent fallback, and a role's thinking suffix", async () => {
    dir = mkdtempSync(join(tmpdir(), "subagent-argv-"));
    mkdirSync(join(dir, "pstack-pi"));
    writeFileSync(join(dir, "pstack-pi", "models.json"), JSON.stringify({ version: 1, roles: { review: "role/review:xhigh", judgment: "role/judgment" } }));
    process.env.PI_CODING_AGENT_DIR = dir;
    const argv = (params: object, defs: object | null) => api().piModelArgs(params, defs, parent);
    assert.deepEqual(await argv({}, { role: "judgment", model: "old/pin", thinking: "medium" }), ["--model", "role/judgment:medium"]);
    assert.deepEqual(await argv({}, { role: "review", thinking: "medium" }), ["--model", "role/review:xhigh"]);
    assert.deepEqual(await argv({}, { thinking: "minimal" }), ["--model", "parent/model:minimal"]);
    assert.deepEqual(await argv({ model: "x/explicit" }, { role: "review" }), ["--model", "x/explicit"]);
    assert.deepEqual(await api().piModelArgs({}, null, undefined), []);
  });

  it("runs a child on the parent's model at the parent's thinking level unless the call or a pinned choice sets one", async () => {
    dir = mkdtempSync(join(tmpdir(), "subagent-thinking-"));
    mkdirSync(join(dir, "pstack-pi"));
    writeFileSync(join(dir, "pstack-pi", "models.json"), JSON.stringify({ version: 1, roles: { review: "role/review:low", judgment: "role/judgment" } }));
    process.env.PI_CODING_AGENT_DIR = dir;
    const argv = (params: object, defs: object | null) => api().piModelArgs(params, defs, parent, "xhigh");
    assert.deepEqual(await argv({}, null), ["--model", "parent/model:xhigh"]);
    assert.deepEqual(await argv({ thinking: "low" }, null), ["--model", "parent/model"]);
    assert.deepEqual(await argv({ role: "review" }, null), ["--model", "role/review:low"]);
    assert.deepEqual(await argv({ role: "judgment" }, null), ["--model", "role/judgment"]);
    assert.deepEqual(await argv({ model: "x/pinned:medium" }, null), ["--model", "x/pinned:medium"]);
  });

  it("the subagent tool takes a role from the shared list", () => {
    for (const name of CHILD_ENV) delete process.env[name];
    const pi = fakePi();
    const schemas: any[] = [];
    interactiveSubagents({ ...pi.api, registerTool: (tool: any) => schemas.push(tool) });
    const subagent = schemas.find((tool) => tool.name === "subagent");
    assert.ok(Check(subagent.parameters, { name: "n", task: "t", role: "review" }));
    assert.ok(!Check(subagent.parameters, { name: "n", task: "t", role: "nope" }));
  });

  it("bundled agents pin roles, not stale model ids", () => {
    const defaults = (name: string) => api().loadAgentDefaults(name);
    assert.deepEqual([defaults("reviewer").role, defaults("reviewer").model], ["review", undefined]);
    assert.deepEqual([defaults("planner").role, defaults("planner").model], ["judgment", undefined]);
    assert.deepEqual([defaults("scout").role, defaults("scout").model], ["scout", undefined]);
    for (const name of ["worker", "visual-tester"]) assert.deepEqual([defaults(name).role, defaults(name).model], [undefined, undefined], name);
    assert.equal(defaults("claude-code").model, "sonnet");
  });
});

describe("evidence notice on a review or verify child's reply", () => {
  const tested = [
    "1. The cache key drops the tenant.",
    "Evidence: ran node --test cache.test.ts",
    "",
    "2. The retry loop never sleeps.",
    "Evidence: read src/retry.ts:42",
  ].join("\n");

  it("adds nothing when every finding cites a run or a read", () => {
    assert.equal(withEvidenceNotice(tested, "review"), tested);
  });

  it("flags findings that rest on memory", () => {
    const reply = `${tested}\n\n3. The driver rejects this type.\nEvidence: memory`;
    assert.equal(withEvidenceNotice(reply, "review"),
      `${reply}\n\npstack: 1 finding rests on memory. Test it before acting on it.`);
  });

  it("flags findings with no evidence tag", () => {
    const reply = [
      "### [P1] Missing index",
      "Steps:",
      "1. run the query",
      "2. read the plan",
      "Evidence: ran scripts/explain.sh",
      "",
      "### [P2] Stale comment",
      "The comment names the old flag.",
      "",
      "### [P2] Unused import",
      "",
      "## What's good",
      "- Clear names",
    ].join("\n");
    assert.equal(withEvidenceNotice(reply, "verify"),
      `${reply}\n\npstack: 2 findings have no evidence tag. Test them before acting on them.`);
  });

  it("counts memory and untagged findings together", () => {
    const reply = [
      "1. A", "Evidence: memory",
      "2. B", "**Evidence:** memory",
      "3. C",
      "```", "Evidence: ran inside a code block", "```",
    ].join("\n");
    assert.equal(withEvidenceNotice(reply, "review"),
      `${reply}\n\npstack: 2 findings rest on memory and 1 has no evidence tag. Test them before acting on them.`);
  });

  it("leaves other roles' replies alone", () => {
    const reply = "1. A\nEvidence: memory\n2. B";
    for (const role of ["scout", "judgment", undefined]) assert.equal(withEvidenceNotice(reply, role), reply);
  });

  it("adds nothing to a reply with no findings", () => {
    assert.equal(withEvidenceNotice("No findings. The change looks right.", "review"), "No findings. The change looks right.");
  });
});

describe("runSubagentToEnd, the runner behind wait: true", () => {
  const api = () => (subagentsModule as any).__test__;
  const slots = () => api().spawnSlots;
  const params = { name: "child", task: "do it" };
  const ctx = {} as any;
  const running = { id: "x", name: "child" } as any;
  const done = async () => ({ name: "child", task: "do it", summary: "done", exitCode: 0, elapsed: 0 });
  afterEach(() => slots().clear());

  async function start(hasUI: boolean) {
    const pi = fakePi();
    interactiveSubagents(pi.api);
    for (const handler of pi.handlers.get("session_start") ?? []) await handler({}, { hasUI, ui: { setWidget() {} } });
    return pi;
  }

  it("waits for a slot past the cap, and an abort drops the wait", { timeout: 2000 }, async () => {
    await start(false);
    for (let i = 0; i < 10; i++) slots().take(`tool-${i}`);
    const stop = new AbortController();
    const pending = api().runSubagentToEnd(params, ctx, stop.signal, undefined, () => assert.fail("launched past the cap"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(slots().waiting.map((entry: { name: string }) => entry.name), ["child"]);
    stop.abort();
    assert.equal((await pending).error, "cancelled");
    assert.equal(slots().held, 10);
    assert.deepEqual(slots().waiting, []);
  });

  it("launches with auto-exit, the append system prompt, and the thinking level", async () => {
    await start(false);
    let options: unknown;
    const result = await api().runSubagentToEnd(params, ctx, new AbortController().signal, "low",
      async (_params: unknown, _ctx: unknown, given: unknown) => { options = given; return running; }, done);
    assert.equal(result.summary, "done");
    assert.deepEqual(options, { autoExit: true, systemPromptMode: "append", thinking: "low", headless: !isMuxAvailable() });
  });

  it("passes the call's thinking level through", async () => {
    let seen: unknown;
    await api().runSubagentAndWait({ ...params, thinking: "high" }, ctx, undefined,
      async (_params: unknown, _ctx: unknown, _signal: unknown, thinking: unknown) => { seen = thinking; return done(); });
    assert.equal(seen, "high");
  });

  it("frees its slot when the launch fails", async () => {
    await start(false);
    await assert.rejects(api().runSubagentToEnd(params, ctx, new AbortController().signal, undefined,
      async () => { throw new Error("no pane"); }), /no pane/);
    assert.equal(slots().held, 0);
  });

  it("starts the widget timer only when the parent has a UI", async () => {
    const timer = Symbol.for("pi-subagents/widget-interval");
    for (const hasUI of [false, true]) {
      await start(hasUI);
      let seen: unknown;
      await api().runSubagentToEnd(params, ctx, new AbortController().signal, undefined, async () => running,
        async () => { seen = (globalThis as any)[timer]; return done(); });
      assert.equal(Boolean(seen), hasUI);
      clearInterval((globalThis as any)[timer]);
      (globalThis as any)[timer] = null;
    }
  });
});

describe("subagent with wait: true", () => {
  const fakePiScript = join(dirname(fileURLToPath(import.meta.url)), "fake-pi.mjs");
  const ENV = ["PI_SUBAGENT_MUX", "TMUX", "PI_CODING_AGENT_DIR", "PATH", "CMUX_SOCKET_PATH"] as const;
  const savedEnv = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
  const savedScript = process.argv[1];
  let root: string;
  let shutdown = async () => {};

  /**
   * Each wait lasts until its event, however long a loaded Mac takes to start a child. The test's `timeout` only
   * ends a test whose event never comes, and its `signal` then stops the wait, so the file can exit. The pause uses
   * the real clock, so it still runs while a test mocks timers.
   */
  const events = { timeout: 60_000 };
  async function until(check: () => boolean, signal: AbortSignal) {
    while (!check()) {
      signal.throwIfAborted();
      await new Promise((resolve) => realSetTimeout(resolve, 20));
    }
  }
  const waitForFile = (file: string, signal: AbortSignal) => until(() => existsSync(file), signal);
  /** The HANG child's pid file holds its own pid and its grandchild's. */
  const pids = (file: string) => readFileSync(file, "utf8").trim().split("\n").map(Number);
  const alive = (pid: number) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  const waitForExit = (pid: number, signal: AbortSignal) => until(() => !alive(pid), signal);

  /** A root Pi with no multiplexer whose children are the fake Pi. */
  async function setup() {
    for (const name of CHILD_ENV) delete process.env[name];
    root = mkdtempSync(join(tmpdir(), "subagent-wait-"));
    process.env.PI_SUBAGENT_MUX = "tmux";
    delete process.env.TMUX;
    process.env.PI_CODING_AGENT_DIR = join(root, "agent");
    process.argv[1] = fakePiScript;
    const tools = new Map<string, any>();
    const messages: any[] = [];
    const base = fakePi();
    const pi = { ...base.api, registerTool: (tool: any) => tools.set(tool.name, tool), sendMessage: (message: any) => messages.push(message) };
    interactiveSubagents(pi);
    shutdown = async () => { for (const handler of base.handlers.get("session_shutdown") ?? []) await handler({}, {}); };
    const sessionFile = join(root, "parent.jsonl");
    writeFileSync(sessionFile, "");
    const ctx = {
      cwd: root,
      hasUI: false,
      model: { provider: "parent", id: "model" },
      thinkingLevel: "xhigh",
      sessionManager: { getSessionFile: () => sessionFile, getSessionId: () => "parent-id", getSessionDir: () => root, getSessionName: () => undefined },
    };
    const call = (params: object, signal = new AbortController().signal) => tools.get("subagent").execute("call", params, signal, undefined, ctx);
    return { call, messages };
  }

  afterEach(async () => {
    await shutdown();
    shutdown = async () => {};
    process.argv[1] = savedScript;
    for (const name of ENV) {
      if (savedEnv[name] === undefined) delete process.env[name];
      else process.env[name] = savedEnv[name];
    }
    (subagentsModule as any).__test__.spawnSlots.clear();
  });

  it("outside cmux and tmux runs the child headless and returns its result with the model and session lines", async () => {
    const { call } = await setup();
    const result = await call({ name: "Look", task: "hello", wait: true });
    const text: string = result.content[0].text;
    const [model, id, path] = text.split("\n");
    assert.equal(model, "resolved-model: parent/model");
    assert.equal(id, "session-id: child-session-id");
    assert.match(path, /^session-path: .*\.jsonl$/);
    assert.ok(existsSync(path.slice("session-path: ".length)));
    const child = JSON.parse(text.slice(text.indexOf("done ") + 5));
    assert.equal(child.args[0], "-p");
    assert.equal(child.autoExit, "1");
    assert.ok(child.denied.split(",").includes("subagent"));
    assert.equal(result.isError, false);
    assert.equal(result.details.status, "finished");
  });

  it("gives a child on the parent's model the parent's thinking level, and the call's level wins", async () => {
    const { call } = await setup();
    const args = async (params: object) => {
      const text: string = (await call({ name: "Level", task: "hello", wait: true, ...params })).content[0].text;
      return JSON.parse(text.slice(text.indexOf("done ") + 5)).args as string[];
    };
    const inherited = await args({});
    assert.equal(inherited[inherited.indexOf("--model") + 1], "parent/model:xhigh");
    const explicit = await args({ thinking: "low" });
    assert.equal(explicit[explicit.indexOf("--model") + 1], "parent/model");
    assert.equal(explicit[explicit.indexOf("--thinking") + 1], "low");
  });

  it("stops a child that runs past timeoutMs, with its whole process group", events, async (t) => {
    const { call } = await setup();
    const pidFile = join(root, "pid");
    // The test moves the clock, so the 500 ms pass only once the child runs, however slowly it starts.
    // This child starts after 1 s, as it may on a loaded Mac.
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const pending = call({ name: "Stuck", task: `START_AFTER 1000\nHANG ${pidFile}`, wait: true, timeoutMs: 500 });
    await waitForFile(pidFile, t.signal);
    const [child, grandchild] = pids(pidFile);
    t.mock.timers.tick(500);
    const result = await pending;
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /timed out after 500 ms/);
    assert.equal(alive(child), false, "the child outlived the call");
    // A grandchild the group kill missed keeps this wait going until the test times out.
    await waitForExit(grandchild, t.signal);
  });

  it("reports a child that exits non-zero as an error, with its stderr", async () => {
    const { call } = await setup();
    const result = await call({ name: "Broken", task: "FAIL", wait: true });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /child exploded/);
  });

  it("throws when the parent aborts, and kills the child", events, async (t) => {
    const { call } = await setup();
    const pidFile = join(root, "pid");
    const stop = new AbortController();
    const pending = call({ name: "Stuck", task: `HANG ${pidFile}`, wait: true }, stop.signal);
    await waitForFile(pidFile, t.signal);
    stop.abort();
    await assert.rejects(pending, /aborted/);
    const [child, grandchild] = pids(pidFile);
    assert.equal(alive(child), false, "the child outlived the call");
    await waitForExit(grandchild, t.signal);
  });

  it("runs two wait calls side by side", events, async () => {
    const { call } = await setup();
    // Each child finishes only once the other has started, so two calls that run one after the other never finish.
    // B starts 1 s late, as it may on a loaded Mac.
    const [a, b] = [join(root, "a"), join(root, "b")];
    const results = await Promise.all([
      call({ name: "Meet A", task: `MEET ${a} ${b}`, wait: true }),
      call({ name: "Meet B", task: `START_AFTER 1000\nMEET ${b} ${a}`, wait: true }),
    ]);
    for (const result of results) assert.equal(result.isError, false, result.content[0].text);
  });

  it("without wait, launches headless and delivers the result later as a new turn", async () => {
    const { call, messages } = await setup();
    const result = await call({ name: "Background", task: "hello" });
    assert.equal(result.details.status, "started");
    const deadline = Date.now() + 5000;
    while (messages.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(messages[0]?.customType, "subagent_result");
    assert.match(messages[0].content, /completed[\s\S]*done /);
  });

  it("gives a review or verify child the evidence rule in its prompt, and no other child", async () => {
    const { call } = await setup();
    const prompt = async (params: object) => {
      const text: string = (await call({ name: "Prompt", task: "hello", wait: true, ...params })).content[0].text;
      const taskArg: string = JSON.parse(text.slice(text.indexOf("done ") + 5)).args.at(-1);
      return taskArg.startsWith("@") ? readFileSync(taskArg.slice(1), "utf8") : taskArg;
    };
    assert.ok((await prompt({ role: "review" })).includes(EVIDENCE_INSTRUCTION));
    assert.ok((await prompt({ role: "verify" })).includes(EVIDENCE_INSTRUCTION));
    assert.ok((await prompt({ agent: "reviewer" })).includes(EVIDENCE_INSTRUCTION), "the reviewer agent pins role review");
    assert.ok(!(await prompt({ role: "scout" })).includes("Evidence:"));
    assert.ok(!(await prompt({})).includes("Evidence:"));
  });

  it("flags a review child's untested findings in the wait result and the steer message", async () => {
    const { call, messages } = await setup();
    const replyFile = join(root, "reply.md");
    const reply = "1. The driver rejects this type.\nEvidence: memory\n\n2. The test is flaky.\nEvidence: ran npm test";
    writeFileSync(replyFile, reply);
    const notice = "pstack: 1 finding rests on memory. Test it before acting on it.";

    const waited: string = (await call({ name: "Review", task: `REPLY ${replyFile}`, role: "review", wait: true })).content[0].text;
    assert.ok(waited.endsWith(`\n${reply}\n\n${notice}`), waited);
    const scout: string = (await call({ name: "Scout", task: `REPLY ${replyFile}`, role: "scout", wait: true })).content[0].text;
    assert.ok(scout.endsWith(`\n${reply}`), scout);

    await call({ name: "Verify", task: `REPLY ${replyFile}`, role: "verify" });
    const deadline = Date.now() + 5000;
    while (messages.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(messages[0]?.content.includes(`${reply}\n\n${notice}`), messages[0]?.content);
  });

  it("runs the child headless when cmux looks available but its pane will not open", async () => {
    const { call, messages } = await setup();
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "cmux"), `#!/bin/sh\necho "$@" >> ${JSON.stringify(join(root, "cmux.log"))}\necho "Error: workspace create failed" >&2\nexit 1\n`, { mode: 0o755 });
    process.env.PATH = `${bin}:${process.env.PATH}`;
    process.env.PI_SUBAGENT_MUX = "cmux";
    process.env.CMUX_SOCKET_PATH = join(root, "no-such.sock");
    assert.ok(isMuxAvailable());

    const waited = await call({ name: "Fallback", task: "hello", wait: true });
    assert.equal(waited.isError, false, waited.content[0].text);
    assert.match(waited.content[0].text, /^resolved-model: parent\/model\n/);
    assert.equal(JSON.parse(waited.content[0].text.slice(waited.content[0].text.indexOf("done ") + 5)).args[0], "-p");

    assert.equal((await call({ name: "Background", task: "hello" })).details.status, "started");
    const deadline = Date.now() + 5000;
    while (messages.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.match(messages[0]?.content ?? "", /completed[\s\S]*done /);
    assert.match(readFileSync(join(root, "cmux.log"), "utf8"), /workspace/);
  });

  it("kills a descendant that ignores SIGTERM after the grace period, even once the direct child is gone", events, async (t) => {
    root = mkdtempSync(join(tmpdir(), "subagent-group-"));
    const pidFile = join(root, "grandchild.pid");
    const script = join(root, "parent.mjs");
    writeFileSync(script, `import { spawn } from "node:child_process";
const grandchild = spawn(process.execPath, ["-e", ${JSON.stringify(`process.on("SIGTERM", () => {}); require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`)}], { stdio: "ignore" });
setInterval(() => {}, 1000);
`);
    process.argv[1] = script;
    const proc = spawnHeadless([], { cwd: root, env: process.env });
    await waitForFile(pidFile, t.signal);
    const pid = Number(readFileSync(pidFile, "utf8"));
    const stop = new AbortController();
    const exit = waitForHeadlessExit(proc, stop.signal, 200);
    stop.abort();
    assert.equal((await exit).aborted, true);
    await new Promise((resolve) => setTimeout(resolve, 600));
    let alive = true;
    try { process.kill(pid, 0); } catch { alive = false; }
    if (alive) process.kill(pid, "SIGKILL");
    assert.equal(alive, false, "the descendant outlived the grace period");
  });

  it("refuses subagent_interrupt for a headless child, which has no pane", () => {
    const api = (subagentsModule as any).__test__;
    api.runningSubagents.set("h", { id: "h", name: "Headless", surface: "", statusState: {} });
    try {
      const result = api.handleSubagentInterrupt({ id: "h" }, () => assert.fail("sent Escape"));
      assert.match(result.content[0].text, /headless/);
    } finally {
      api.runningSubagents.delete("h");
    }
  });
});

describe("a real Pi child", () => {
  const perTest = { timeout: 120_000 };
  type Reply = { text?: string; tool?: string; args?: object; drop?: true; refusal?: { status: number; message: string } };
  const piCli = fileURLToPath(new URL("../../../node_modules/@earendil-works/pi-coding-agent/dist/cli.js", import.meta.url));
  const extensionPath = (name: string) => fileURLToPath(new URL(`../pi-extension/subagents/${name}.ts`, import.meta.url));
  const working = { text: "Running the full check now.", tool: "bash", args: { command: "true" } };
  const report = "REPORT: the deploy is live and all 12 checks passed.";
  const ENV = ["PI_CODING_AGENT_DIR", "PI_SUBAGENT_MUX", "TMUX", "PI_OFFLINE", "NODE_OPTIONS"] as const;
  const savedEnv = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
  const savedScript = process.argv[1];
  const cleanups: Array<() => void> = [];
  let modelRequests = 0;

  /**
   * A model that gives these replies in order. A false from `answers` leaves the request hanging, as a slow model does.
   * A `drop` reply starts an answer and then loses the connection. A `refusal` is an HTTP error.
   * A request whose task is "Nested task." gets the reply `nested` resolves to. A reply given as a function runs when its request comes.
   */
  async function setup(replies: Array<Reply | (() => Promise<Reply>)>, answers = () => true, nested?: Promise<Reply>) {
    const root = mkdtempSync(join(tmpdir(), "subagent-done-"));
    let requests = 0;
    modelRequests = 0;
    const server = createServer(async (request, response) => {
      let body = "";
      for await (const part of request) body += part;
      modelRequests++;
      if (!answers()) return;
      const task = JSON.stringify(JSON.parse(body).messages.find((message: { role: string }) => message.role === "user"));
      const next = task.includes("Nested task.") ? await nested : replies[requests++];
      const reply = typeof next === "function" ? await next() : next;
      const { text, tool, args = {}, drop, refusal } = reply ?? { text: "Goodbye." };
      if (refusal) {
        response.writeHead(refusal.status, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: refusal.message } }));
        return;
      }
      const delta = {
        role: "assistant",
        ...(text ? { content: text } : {}),
        ...(tool ? { tool_calls: [{ index: 0, id: `call-${requests}`, type: "function", function: { name: tool, arguments: JSON.stringify(args) } }] } : {}),
      };
      const chunk = (choice: object) => `data: ${JSON.stringify({ id: "r", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, ...choice }] })}\n\n`;
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (drop) {
        response.write(chunk({ delta: { role: "assistant", content: "Half an ans" }, finish_reason: null }), () => response.destroy());
        return;
      }
      response.end(`${chunk({ delta, finish_reason: null })}${chunk({ delta: {}, finish_reason: tool ? "tool_calls" : "stop" })}data: [DONE]\n\n`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => { server.close(); server.closeAllConnections(); });
    const agentDir = join(root, "agent");
    mkdirSync(agentDir);
    writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { fixture: {
      baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, api: "openai-completions", apiKey: "k",
      models: [{ id: "m", reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 1000 }],
    } } }));
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.PI_OFFLINE = "1";
    process.env.PI_SUBAGENT_MUX = "tmux";
    delete process.env.TMUX;
    return root;
  }

  /** Starts a child that stays open between turns, as one in a pane does. RPC mode needs no terminal. */
  function startOpenChild(root: string, env: Record<string, string>, extensions = ["subagent-done"], tools = "bash,subagent_done") {
    const sessionFile = join(root, "child.jsonl");
    // This suite may itself run in a subagent, whose variables name that subagent's own session.
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("PI_SUBAGENT_")));
    const child = spawn(process.execPath, [piCli, "--mode", "rpc", "--session", sessionFile, "--model", "fixture/m", "--tools", tools, ...extensions.flatMap((name) => ["-e", extensionPath(name)])],
      { cwd: root, env: { ...inherited, ...env }, stdio: ["pipe", "pipe", "ignore"] });
    cleanups.push(() => child.kill("SIGKILL"));
    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
    child.stdin.on("error", () => {}); // A child that exited too soon fails the test's own checks.
    const lines = createInterface({ input: child.stdout });
    const event = (matches: (event: any) => boolean) => new Promise<void>((resolve) => {
      lines.on("line", (line) => { if (matches(JSON.parse(line))) resolve(); });
    });
    const turnEnded = event(({ type }) => type === "agent_end");
    /** Types a message as the user does, and waits until Pi has taken it. */
    const type = (message: string) => {
      const taken = event((event) => event.type === "response" && event.id === message);
      child.stdin.write(`${JSON.stringify({ id: message, type: "prompt", message, streamingBehavior: "steer" })}\n`);
      return taken;
    };
    const abort = () => { child.stdin.write(`${JSON.stringify({ type: "abort" })}\n`); };
    void type("Check the deploy.");
    return { sessionFile, exited, turnEnded, type, event, abort };
  }

  /** Watches an open child the way the parent watches a pane, and resolves to what the parent is told. */
  const watch = (sessionFile: string) => (subagentsModule as any).__test__.watchSubagent(
    { id: "child", name: "child", task: "Check the deploy.", surface: "none", startTime: Date.now(), sessionFile, statusState: createStatusState({ source: "pi", startTimeMs: Date.now() }) },
    new AbortController().signal,
  );

  /** Runs a headless child to its end through the parent's `subagent` tool. */
  function runHeadlessChild(root: string) {
    process.argv[1] = piCli;
    const tools = new Map<string, any>();
    for (const name of CHILD_ENV) delete process.env[name];
    interactiveSubagents({ ...fakePi().api, registerTool: (tool: any) => tools.set(tool.name, tool) });
    const sessionFile = join(root, "parent.jsonl");
    writeFileSync(sessionFile, "");
    return tools.get("subagent").execute("call", { name: "Check", task: "Check the deploy.", wait: true }, new AbortController().signal, undefined, {
      cwd: root, hasUI: false, model: { provider: "fixture", id: "m" }, thinkingLevel: "off",
      sessionManager: { getSessionFile: () => sessionFile, getSessionId: () => "parent", getSessionDir: () => root, getSessionName: () => undefined },
    });
  }

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    process.argv[1] = savedScript;
    for (const name of ENV) {
      if (savedEnv[name] === undefined) delete process.env[name];
      else process.env[name] = savedEnv[name];
    }
  });

  const passesReport = { tool: "subagent_done", args: { report } };
  for (const [how, replies, expected = report] of [
    ["that calls subagent_done without its report is asked for it, and the parent gets the text it then writes", [{ tool: "subagent_done" }, { text: report }]],
    ["that calls subagent_done without its report is asked for it, and the parent gets the report argument of the second call", [{ tool: "subagent_done" }, passesReport]],
    ["that calls subagent_done with a report argument exits on that call, and the parent gets the report", [passesReport]],
    ["that calls subagent_done with text beside its report argument gives the parent both", [{ text: "Checks:", ...passesReport }], `Checks:\n${report}`],
  ] as Array<[string, Reply[], string?]>) it(how, perTest, async () => {
    let heard = false;
    const root = await setup([working, ...replies],
      // The parent reads the session once the child says it is done, so a reply after that comes too late.
      () => !heard && !existsSync(join(root, "child.jsonl.exit")));
    const { sessionFile, exited } = startOpenChild(root, { PI_SUBAGENT_SESSION: join(root, "child.jsonl") });
    const result = await watch(sessionFile);
    heard = true;
    assert.equal(result.summary, expected);
    assert.equal(await exited, 0);
  });

  it("that calls subagent_done right after its report returns that report, not a later goodbye", perTest, async () => {
    const root = await setup([working, { text: report, tool: "subagent_done" }]);
    const result = await runHeadlessChild(root);
    assert.equal(result.content[0].text.split("\n").at(-1), report);
  });

  const startNested = { tool: "subagent", args: { name: "Nested", task: "Nested task." } };
  const lastMessage = (sessionFile: string) => findLastAssistantMessage(getNewEntries(sessionFile, 0));
  const startDelegatingChild = (root: string, env: Record<string, string> = {}) =>
    startOpenChild(root, env, ["index", "subagent-done"], "bash,subagent,subagent_done");

  for (const [kind, env] of [["an open child", {}], ["an auto-exit child", { PI_SUBAGENT_AUTO_EXIT: "1" }]] as const) {
    it(`that calls subagent_done without a report, then starts its own child, stays open until that child's result arrives: ${kind}`, perTest, async () => {
      let finishNested = (_reply: Reply) => {};
      const root = await setup([
        working, { tool: "subagent_done" }, startNested, { tool: "subagent_done" }, { text: "Waiting for Nested." }, { text: report },
      ], undefined, new Promise((resolve) => { finishNested = resolve; }));
      const { sessionFile, exited, turnEnded } = startDelegatingChild(root, env);
      await turnEnded;
      finishNested({ text: "NESTED RESULT" });
      assert.equal(await exited, 0);
      assert.match(readFileSync(sessionFile, "utf8"), /"customType":"subagent_result".*NESTED RESULT/);
      assert.equal(lastMessage(sessionFile), report);
    });
  }

  it("that calls subagent_done without a report but with abandon_children closes after the report, though its own child still runs", perTest, async () => {
    const root = await setup([startNested, { tool: "subagent_done", args: { abandon_children: true } }, { text: report }], undefined, new Promise(() => {}));
    const { sessionFile, exited } = startDelegatingChild(root);
    assert.equal(await exited, 0);
    assert.equal(lastMessage(sessionFile), report);
  });

  it("that calls subagent_done without a report stays open when the user then types", perTest, async () => {
    const root = await setup([
      working, { tool: "subagent_done" },
      async () => { await child.type("Which region?"); return { text: "Half a report" }; },
      { text: "us-east-1" },
      { text: report, tool: "subagent_done" },
    ]);
    const child = startOpenChild(root, {});
    await child.turnEnded;
    await child.type("Thanks, finish up.");
    assert.equal(await child.exited, 0);
    assert.equal(lastMessage(child.sessionFile), report);
  });

  it("that calls subagent_done twice with no report, and with no parent waiting, still exits", perTest, async () => {
    const root = await setup([working, { tool: "subagent_done" }, { tool: "subagent_done" }]);
    assert.equal(await startOpenChild(root, {}).exited, 0);
  });

  describe("whose model connection drops", () => {
    const drop: Reply = { drop: true };
    /** One request and the 3 tries Pi makes after it. */
    const outlastsPi = [drop, drop, drop, drop];

    /** Pi's own retries start 1 ms apart. The child's 30 second and 2 minute waits pass at once unless `realWaits`. */
    async function setupDrops(replies: Reply[], { realWaits = false } = {}) {
      const root = await setup(replies);
      writeFileSync(join(root, "agent", "settings.json"), JSON.stringify({ retry: { baseDelayMs: 1 } }));
      const preload = join(root, "waits.mjs");
      writeFileSync(preload, `import { syncBuiltinESMExports } from "node:module";
import timers from "node:timers/promises";
const real = timers.setTimeout;
timers.setTimeout = (ms, ...args) => real(ms === 30_000 || ms === 120_000 ? 0 : ms, ...args);
syncBuiltinESMExports();
`);
      if (!realWaits) process.env.NODE_OPTIONS = `--import ${preload}`;
      return root;
    }

    /** What the parent is told of a child in a pane, and of a headless one. */
    const parentHears = {
      "in a pane": async (root: string) => {
        const { sessionFile, exited } = startOpenChild(root, { PI_SUBAGENT_AUTO_EXIT: "1", PI_SUBAGENT_SESSION: join(root, "child.jsonl") });
        const result = await watch(sessionFile);
        await exited;
        return { failed: result.exitCode !== 0, text: `${result.errorMessage ?? result.summary}\n${result.sessionFile}` };
      },
      headless: async (root: string) => {
        const result = await runHeadlessChild(root);
        return { failed: result.isError, text: result.content[0].text };
      },
    };

    for (const [where, hears] of Object.entries(parentHears)) {
      for (const [what, replies] of [
        ["once, so that Pi's own retry answers", [drop, passesReport]],
        ["until Pi's retries run out", [...outlastsPi, passesReport]],
        ["for all but the last try", [...outlastsPi, ...outlastsPi, drop, drop, drop, passesReport]],
        ["again after it got going, with a full set of tries each time", [...outlastsPi, ...outlastsPi, working, ...outlastsPi, ...outlastsPi, passesReport]],
      ] as Array<[string, Reply[]]>) it(`${what}, finishes and returns only its report: ${where}`, perTest, async () => {
        const heard = await hears(await setupDrops(replies));
        assert.equal(heard.failed, false, heard.text);
        assert.ok(heard.text.includes(report), heard.text);
        assert.equal(modelRequests, replies.length);
      });

      it(`for good, fails after 12 requests with the error and the session path: ${where}`, perTest, async () => {
        const heard = await hears(await setupDrops(Array(20).fill(drop)));
        assert.equal(heard.failed, true, heard.text);
        assert.match(heard.text, /terminated[\s\S]*\.jsonl/);
        assert.equal(modelRequests, 12);
      });

      for (const [what, refusal] of [
        ["login is refused", { status: 401, message: "Provided authentication token is expired." }],
        ["request breaks a policy", { status: 400, message: "This request was blocked under the usage policy." }],
        ["quota is used up", { status: 429, message: "insufficient_quota" }],
      ] as const) it(`but whose ${what} fails after that one request: ${where}`, perTest, async () => {
        const heard = await hears(await setupDrops([{ refusal }]));
        assert.equal(heard.failed, true, heard.text);
        assert.ok(heard.text.includes(refusal.message), heard.text);
        assert.equal(modelRequests, 1);
      });
    }

    it("stays open when the user presses Escape while it waits to carry on", perTest, async () => {
      const root = await setupDrops([...outlastsPi, { text: "The answer to Thanks." }], { realWaits: true });
      const exitFile = join(root, "child.jsonl.exit");
      const child = startOpenChild(root, { PI_SUBAGENT_AUTO_EXIT: "1", PI_SUBAGENT_SESSION: join(root, "child.jsonl") });
      const settled = child.event(({ type }) => type === "agent_settled");
      await child.event(({ type, entry }) => type === "entry_appended" && entry.customType === "subagent_carry_on");
      child.abort();
      await settled;
      assert.equal(existsSync(exitFile), false);
      assert.equal(modelRequests, 4);
      await child.type("Thanks.");
      assert.equal(await child.exited, 0);
      assert.equal(lastMessage(child.sessionFile), "The answer to Thanks.");
    });
  });
});

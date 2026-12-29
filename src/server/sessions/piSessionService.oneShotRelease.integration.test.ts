import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import {
  createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices, SessionManager, SettingsManager,
} from "../../piSdk.js";
import { getBuiltinExtensionFactories } from "./builtinExtensionFactories.js";
import { createPiSessionManagerGateway } from "./piSessionManagerGateway.js";
import { PiSessionService, type PiSessionServiceDependencies } from "./piSessionService.js";
import { CapturingSessionEventHub, createTestModelRuntime, testModel } from "./piSessionService.testSupport.js";
import { SessionUnreadStore } from "./sessionUnreadStore.js";

// A one-shot run (plugin `run()`, e.g. a scheduled task) hosts a real SDK
// runtime whose stdio MCP server is a child process. The hosted runtime must
// go away once the initial turn settles, while the persisted conversation and
// its unread completion remain. Only the model transport is stubbed.
const mcpFixture = String.raw`
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const markers = process.argv[2];
writeFileSync(join(markers, process.pid + ".started"), "started");
process.on("exit", () => writeFileSync(join(markers, process.pid + ".stopped"), "stopped"));
process.on("SIGTERM", () => process.exit(0));
const lines = createInterface({ input: process.stdin });
lines.on("close", () => process.exit(0));
lines.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  let result;
  switch (request.method) {
    case "initialize":
      result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "release-fixture", version: "1.0.0" } };
      break;
    case "tools/list":
      result = { tools: [{ name: "release_echo", description: "Echo", inputSchema: { type: "object", properties: {} } }] };
      break;
    default:
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "Method not found" } }) + "\n");
      return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n");
});
`;

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    throw error;
  }
}

it("releases a one-shot run's runtime and its stdio MCP process after completion while the conversation stays listed and unread", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-web-one-shot-release-"));
  const agentDir = join(directory, "agent");
  const sessionDir = join(directory, "sessions");
  const markers = join(directory, "processes");
  const fixturePids = async () => (await readdir(markers))
    .filter((name) => name.endsWith(".started"))
    .map((name) => Number(name.split(".")[0]))
    .sort((a, b) => a - b);
  let service: PiSessionService | undefined;
  // Hold the stubbed model until the test has observed the live MCP process.
  let answerModel: () => void = () => undefined;
  const modelAnswer = new Promise<void>((resolve) => { answerModel = resolve; });
  try {
    await mkdir(agentDir);
    await mkdir(markers);
    // MCP's default config/log paths use getAgentDir(), not the loader's agentDir.
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    vi.stubEnv("PI_OFFLINE", "1");
    await writeFile(join(directory, "mcp-fixture.mjs"), mcpFixture);
    await writeFile(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: {
      fixture: { command: process.execPath, args: [join(directory, "mcp-fixture.mjs"), markers] },
    } }));
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({
      defaultTools: [], cacheWarming: "off", retry: { enabled: false }, compaction: { enabled: false },
    }));
    const modelRuntime = await createTestModelRuntime();
    await modelRuntime.setRuntimeApiKey("anthropic", "isolated-test-key");
    let runtimeCreations = 0;
    const createAgentRuntime: NonNullable<PiSessionServiceDependencies["createAgentRuntime"]> = async (_factory, options) => {
      if (!(options.sessionManager instanceof SessionManager)) throw new Error("Expected a file-backed SessionManager");
      runtimeCreations += 1;
      const settingsManager = SettingsManager.create(directory, agentDir);
      const services = await createAgentSessionServices({
        cwd: directory, agentDir, settingsManager, modelRuntime,
        resourceLoaderOptions: {
          extensionFactories: await getBuiltinExtensionFactories(),
          noSkills: true, noPromptTemplates: true, noThemes: true,
          agentsFilesOverride: () => ({ agentsFiles: [] }),
        },
      });
      const runtime = await createAgentSessionRuntime(async ({ sessionManager }) => ({
        ...await createAgentSessionFromServices({ services, sessionManager, model: testModel() }),
        services, diagnostics: services.diagnostics,
      }), { cwd: directory, agentDir, sessionManager: options.sessionManager });
      runtime.session.agent.streamFunction = () => {
        const message: AssistantMessage = {
          role: "assistant", api: "anthropic-messages", provider: "anthropic", model: testModel().id,
          content: [{ type: "text", text: "Scheduled work finished" }], stopReason: "stop", timestamp: Date.now(),
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        };
        const stream = createAssistantMessageEventStream();
        void modelAnswer.then(() => {
          stream.push({ type: "done", reason: "stop", message });
          stream.end(message);
        });
        return stream;
      };
      return runtime;
    };
    const hub = new CapturingSessionEventHub();
    service = new PiSessionService(hub, {
      agentDir, modelRuntime, createAgentRuntime, heartbeatIntervalMs: 60_000, oneShotReleaseGraceMs: 0,
      sessionManager: createPiSessionManagerGateway({ agentDir, env: { PI_CODING_AGENT_SESSION_DIR: sessionDir } }),
      unreadStore: new SessionUnreadStore({ createCatalogId: () => "catalog-test" }),
    });

    const run = await service.startOneShotRun(directory, "Do the scheduled work", new AbortController().signal);
    await expect.poll(fixturePids, { timeout: 10_000 }).toHaveLength(1);
    const [mcpPid] = await fixturePids();
    if (mcpPid === undefined) throw new Error("MCP fixture did not start");
    expect(processIsAlive(mcpPid)).toBe(true);
    expect(service.activeCount()).toBe(1);
    // The MCP server was alive while the run was hosted; now let the model answer.
    answerModel();
    await run.completion;

    await expect.poll(() => service?.activeCount(), { timeout: 10_000 }).toBe(0);
    await expect.poll(() => readdir(markers), { timeout: 10_000 }).toContain(`${String(mcpPid)}.stopped`);
    await expect.poll(() => processIsAlive(mcpPid), { timeout: 10_000 }).toBe(false);

    const ref = { id: run.id, cwd: directory };
    const listed = await service.list(directory);
    expect(listed.map((session) => session.id)).toEqual([run.id]);
    expect(listed[0]?.archived).not.toBe(true);
    expect((await service.unreadCatalog()).sessions).toMatchObject([{ sessionId: run.id }]);
    expect(hub.globalEvents.filter((event) => event.type === "session.created")).toHaveLength(1);

    // Reopening re-hosts the persisted transcript on demand, like any unloaded session.
    const page = await service.messages(ref);
    expect(JSON.stringify(page.messages)).toContain("Scheduled work finished");
    expect(service.activeCount()).toBe(1);
    expect(runtimeCreations).toBe(2);
    await expect.poll(fixturePids, { timeout: 10_000 }).toHaveLength(2);
    // The on-demand re-host is ordinary user hosting: it is not auto-released.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(service.activeCount()).toBe(1);
  } finally {
    answerModel();
    try {
      await service?.dispose();
    } finally {
      // Assertion-failure safety net, deliberately after the disposal assertions above.
      const pids = await fixturePids().catch(() => []);
      try {
        for (const pid of pids.filter(processIsAlive)) process.kill(pid, "SIGKILL");
        await expect.poll(() => pids.filter(processIsAlive), { timeout: 5_000 }).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
        await rm(directory, { recursive: true, force: true });
      }
    }
  }
}, 30_000);

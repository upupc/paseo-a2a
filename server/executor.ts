import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { Role, TaskState, type Part } from "@a2a-js/sdk";
import { AgentEvent, type AgentExecutor, type ExecutionEventBus, type RequestContext } from "@a2a-js/sdk/server";
import type { PaseoAgentHandle, PaseoApi } from "@getpaseo/client";
import type { Settings } from "../shared/contracts";
import { defaultPermissionMode } from "./permissions";
import type { Store } from "./store";
import { taskTitle } from "./task-title";

const runCli = promisify(execFile);
const label = { source: "paseo-a2a" };

function part(text: string): Part {
  return { content: { $case: "text", value: text }, filename: "", mediaType: "text/plain", metadata: undefined };
}

function sendStatus(bus: ExecutionEventBus, taskId: string, contextId: string, state: TaskState, text?: string) {
  bus.publish(AgentEvent.statusUpdate({
    taskId, contextId, metadata: undefined,
    status: {
      state, timestamp: new Date().toISOString(),
      message: text ? {
        messageId: randomUUID(), role: Role.ROLE_AGENT, taskId, contextId, parts: [part(text)],
        extensions: [], referenceTaskIds: [], metadata: undefined,
      } : undefined,
    },
  }));
}

type ActiveTurn = {
  handle?: PaseoAgentHandle;
  turnId?: string;
  cancelled: boolean;
  stopping?: Promise<void>;
};

export class Executor implements AgentExecutor {
  private readonly active = new Map<string, ActiveTurn>();
  private readonly busyContexts = new Set<string>();

  constructor(
    private readonly store: Store, private readonly paseo: PaseoApi, private readonly url: URL,
    private readonly password?: string,
  ) {}

  private cli(args: string[], timeout: number) {
    const host = this.url.protocol === "wss:" ? "wss://" + this.url.host : this.url.host;
    return runCli("paseo", ["--host", host, ...args], {
      timeout, env: { ...process.env, PASEO_PASSWORD: this.password ?? "" },
    });
  }

  private async sessionAgent(owner: string, contextId: string, settings: Settings, text: string) {
    const session = this.store.session(owner, contextId);
    if (session?.agent_id) {
      const handle = this.paseo.agents.ref(session.agent_id);
      if (!await handle.refresh()) throw new Error("The Paseo session no longer exists.");
      return handle;
    }
    if (session?.legacy_thread) {
      const { stdout } = await this.cli(["import", "--provider", "codex", "--cwd", settings.workspace,
        "--label", "source=paseo-a2a", "--json", session.legacy_thread], 30_000);
      const handle = this.paseo.agents.ref(JSON.parse(stdout).agentId);
      this.store.saveSession(owner, contextId, handle.id);
      return handle;
    }

    const title = taskTitle(text, contextId);
    const handle = await this.paseo.agents.create({
      cwd: settings.workspace, config: { provider: settings.provider + "/" + settings.model, modeId: settings.mode },
      title, labels: label, idempotencyKey: createKey(owner, contextId),
    });
    this.store.saveSession(owner, contextId, handle.id);
    if (handle.workspaceId) {
      void this.paseo.workspaces.ref(handle.workspaceId).setTitle(title).catch((error: unknown) => {
        console.warn("Paseo A2A could not set the workspace title.", error instanceof Error ? error.name : "");
      });
    }
    return handle;
  }

  async execute(request: RequestContext, bus: ExecutionEventBus) {
    const { taskId, contextId, userMessage } = request;
    const owner = request.context.user?.userName;
    if (!owner) throw new Error("An authenticated A2A caller is required.");
    const key = createKey(owner, contextId);
    bus.publish(AgentEvent.task(request.task ?? {
      id: taskId, contextId, history: [userMessage], artifacts: [], metadata: undefined,
      status: { state: TaskState.TASK_STATE_SUBMITTED, timestamp: new Date().toISOString(), message: undefined },
    }));
    if (request.context.tenant || this.busyContexts.has(key)) {
      sendStatus(bus, taskId, contextId, TaskState.TASK_STATE_REJECTED, "This tenant or concurrent turn is unavailable.");
      return;
    }
    const blocks = userMessage.parts.map((value) => value.content);
    if (blocks.length === 0 || blocks.some((value) => value?.$case !== "text")) {
      sendStatus(bus, taskId, contextId, TaskState.TASK_STATE_REJECTED, "This agent accepts text messages.");
      return;
    }
    const text = blocks.map((value) => value?.$case === "text" ? value.value : "").join("\n");
    const turn: ActiveTurn = { cancelled: false };
    this.busyContexts.add(key);
    this.active.set(taskId, turn);
    let unsubscribe: (() => void) | undefined;
    const artifactId = randomUUID();
    let streamed = false;
    const emit = (chunk: string, lastChunk = false) => {
      bus.publish(AgentEvent.artifactUpdate({
        taskId, contextId, append: streamed, lastChunk, metadata: undefined,
        artifact: { artifactId, name: "Agent reply", description: "", parts: chunk ? [part(chunk)] : [],
          metadata: undefined, extensions: [] },
      }));
      streamed = true;
    };
    try {
      const settings = this.store.settings().settings;
      const handle = await this.sessionAgent(owner, contextId, settings, text);
      const snapshot = (await handle.refresh())?.agent;
      if (!snapshot) throw new Error("The Paseo session no longer exists.");
      if (snapshot.status === "running") throw new Error("This Paseo agent already has a running turn.");
      const mode = snapshot.provider === settings.provider ? settings.mode
        : defaultPermissionMode(await this.paseo.providers.listModes(snapshot.provider, { cwd: snapshot.cwd }));
      if (!mode) throw new Error("No permission mode is configured for this Paseo session.");
      const messageId = randomUUID();
      let ownsMessage = false;
      const subscription = handle.timeline.subscribe(({ event }) => {
        if (!turn.handle) return;
        if (event.type === "timeline" && event.item.type === "user_message") {
          ownsMessage = event.item.clientMessageId === messageId || event.item.messageId === messageId;
          if (ownsMessage && event.turnId) turn.turnId = event.turnId;
        }
        if (event.type === "turn_started" && ownsMessage && !turn.turnId) turn.turnId = event.turnId;
        if (event.type === "timeline" && event.item.type === "assistant_message"
          && (event.turnId && turn.turnId ? event.turnId === turn.turnId : ownsMessage)) {
          emit(event.item.text);
        }
        if (event.type === "permission_requested" && ownsMessage) {
          sendStatus(bus, taskId, contextId, TaskState.TASK_STATE_WORKING, "Approve the request in Paseo to continue.");
        }
      });
      unsubscribe = subscription;
      await subscription.ready;
      if (!turn.cancelled) {
        turn.handle = handle;
        const completion = handle.run(text, {
          messageId, activeTurnBehavior: "queue", timeoutMs: 60 * 60 * 1000,
          sessionMode: mode,
        });
        sendStatus(bus, taskId, contextId, TaskState.TASK_STATE_WORKING);
        let result = await completion;
        const deadline = Date.now() + 60 * 60 * 1000;
        while (!turn.cancelled && result.status === "permission" && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          result = await handle.waitForFinish(Math.max(1000, deadline - Date.now()));
        }
        if (!turn.cancelled && result.status !== "idle") {
          throw new Error("Paseo turn ended with status " + result.status);
        }
        if (!turn.cancelled) emit(streamed ? "" : result.lastMessage ?? "", true);
      }
      if (turn.stopping) await turn.stopping;
      sendStatus(bus, taskId, contextId, turn.cancelled ? TaskState.TASK_STATE_CANCELED : TaskState.TASK_STATE_COMPLETED);
    } catch {
      sendStatus(bus, taskId, contextId, TaskState.TASK_STATE_FAILED, "The Paseo turn could not be completed.");
    } finally {
      unsubscribe?.();
      this.active.delete(taskId);
      this.busyContexts.delete(key);
    }
  }

  async cancelTask(taskId: string) {
    const turn = this.active.get(taskId);
    if (!turn) return;
    if (turn.stopping) return turn.stopping;
    turn.cancelled = true;
    const handle = turn.handle;
    if (!handle) return;
    turn.stopping = (async () => {
      // Allow a request already sent to Paseo to become visible before trying to stop it.
      for (let attempt = 0; attempt < 10 && this.active.get(taskId) === turn; attempt++) {
        const current = (await handle.refresh())?.agent.activeTurn;
        if (current && turn.turnId === current.turnId) {
          await this.cli(["stop", handle.id], 15_000);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    })();
    await turn.stopping;
  }
}

function createKey(owner: string, contextId: string) {
  return JSON.stringify([owner, contextId]);
}

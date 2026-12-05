import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgentEvent } from "@a2a-js/sdk/server";
import { type AgentExecutor } from "@a2a-js/sdk/server";
import { TaskState } from "@a2a-js/sdk";
import { HttpService } from "../server/http";
import { defaultSettings, Store } from "../server/store";
import { settingsSchema } from "../shared/contracts";

const executor: AgentExecutor = {
  async execute({ taskId: id, contextId, userMessage }, bus) {
    bus.publish(AgentEvent.task({
      id, contextId, status: { state: TaskState.TASK_STATE_SUBMITTED, timestamp: "", message: undefined },
      artifacts: [], history: [userMessage], metadata: undefined,
    }));
    bus.publish(AgentEvent.statusUpdate({
      taskId: id, contextId, status: { state: TaskState.TASK_STATE_COMPLETED, timestamp: "", message: undefined },
      metadata: undefined,
    }));
  },
  async cancelTask() {},
};

test("HTTP lifecycle and requests stay isolated by device", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-a2a-test-"));
  const store = new Store(join(dir, "state.db"));
  const service = new HttpService(store, executor);
  const listener = createServer();
  try {
    await new Promise<void>((resolve) => listener.listen(0, "0.0.0.0", resolve));
    const address = listener.address();
    assert.ok(address && typeof address !== "string");
    const port = address.port;
    await assert.rejects(service.apply({ ...defaultSettings, port }), /EADDRINUSE/);
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    const origin = "http://127.0.0.1:" + port;
    await service.apply({ ...defaultSettings, port });
    const card = await (await fetch(origin + "/.well-known/agent-card.json")).json() as {
      supportedInterfaces: { url: string }[];
      securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: string } } };
    };
    assert.equal(card.supportedInterfaces[0].url, origin);
    assert.equal(card.securitySchemes.bearer.httpAuthSecurityScheme.scheme, "Bearer");

    // A database written before Agent Card skills were configurable has no skills property.
    const oldSettings = { ...defaultSettings, port, skills: undefined };
    store.db.prepare("INSERT INTO settings (id, revision, data) VALUES (1, 1, ?)")
      .run(JSON.stringify(oldSettings));
    assert.deepEqual(store.settings().settings.skills, []);
    const skill = { id: "code-analysis", name: "Code analysis", description: "Analyze source code.", tags: ["analysis"] };
    const settings = { ...store.settings().settings, skills: [skill] };
    assert.equal(settingsSchema.safeParse({ ...settings, skills: [skill, { ...skill, id: "CODE-ANALYSIS" }] }).success, false);
    assert.equal(settingsSchema.safeParse({ ...settings, skills: [{ ...skill, id: "coding" }] }).success, false);
    await service.apply(settings, () => store.saveSettings(settings, 1));
    assert.deepEqual(store.settings().settings.skills, [skill]);
    const updatedCard = await (await fetch(origin + "/.well-known/agent-card.json")).json() as {
      skills: { id: string; name: string; tags: string[] }[];
    };
    assert.deepEqual(updatedCard.skills.map(({ id }) => id), ["coding", skill.id]);
    assert.equal(updatedCard.skills[1].name, skill.name);
    assert.deepEqual(updatedCard.skills[1].tags, skill.tags);

    const first = store.issue("first", false);
    const second = store.issue("second", false);
    const rpc = (method: string, params: object, token?: string) => fetch(origin, {
      method: "POST",
      headers: { "content-type": "application/json", "a2a-version": "1.0",
        ...(token ? { authorization: "Bearer " + token } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    assert.equal((await rpc("ListTasks", {})).status, 401);
    const reply = await (await rpc("SendMessage", {
      message: { messageId: "test", role: "ROLE_USER", parts: [{ text: "test" }] },
    }, first)).json() as { result: { task: { id: string; status: { state: string } } } };
    assert.equal(reply.result.task.status.state, "TASK_STATE_COMPLETED");
    const isolation = await rpc("GetTask", { id: reply.result.task.id }, second);
    assert.equal((await isolation.json() as { error: { code: number } }).error.code, -32001);
    const replacement = store.issue("first", true);
    assert.equal((await rpc("ListTasks", {}, first)).status, 401);
    assert.equal((await rpc("ListTasks", {}, replacement)).status, 200);
    assert.equal(store.revoke("first"), true);
    assert.equal((await rpc("ListTasks", {}, replacement)).status, 401);
    await service.apply({ ...defaultSettings, port, enabled: false });
    assert.equal(service.listening, false);
  } finally {
    if (listener.listening) listener.close();
    await service.close();
    store.close();
    rmSync(dir, { recursive: true });
  }
});

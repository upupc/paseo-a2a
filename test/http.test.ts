import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { get as httpsGet } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgentEvent } from "@a2a-js/sdk/server";
import { type AgentExecutor } from "@a2a-js/sdk/server";
import { TaskState } from "@a2a-js/sdk";
import { HttpService } from "../server/http";
import { defaultPermissionMode } from "../server/permissions";
import { defaultSettings, Store } from "../server/store";
import { certificatePem, credentialPem, generatePem, validatePem } from "../server/tls";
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
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const address = listener.address();
    assert.ok(address && typeof address !== "string");
    const port = address.port;
    const fresh = { ...store.settings().settings, port };
    assert.equal(fresh.enabled, false);
    assert.equal(fresh.mode, "auto");
    assert.equal(fresh.bindHost, "127.0.0.1");
    assert.equal(settingsSchema.safeParse({ ...fresh, bindHost: "192.0.2.10" }).success, false);
    await service.apply(fresh);
    assert.equal(service.listening, false);
    assert.equal(service.cardUrl, null);
    const enabled = { ...fresh, enabled: true };
    await assert.rejects(service.apply(enabled), /EADDRINUSE/);
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    const origin = "http://127.0.0.1:" + port;
    await assert.rejects(service.apply({ ...enabled, publicUrl: "https://paseo.example" }), /configure a TLS PEM/);
    await service.apply(enabled);
    // A second server can bind another address on the same port because A2A only owns loopback.
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(port, "127.0.0.2", resolve);
    });
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    const card = await (await fetch(origin + "/.well-known/agent-card.json", {
      headers: { "X-Forwarded-Host": "elsewhere.example", "X-Forwarded-Proto": "https" },
    })).json() as {
      supportedInterfaces: { url: string }[];
      securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: string } } };
    };
    assert.equal(card.supportedInterfaces[0].url, origin);
    assert.equal(card.securitySchemes.bearer.httpAuthSecurityScheme.scheme, "Bearer");

    // A database written before Agent Card skills were configurable has no skills property.
    const oldSettings = {
      ...enabled, publicUrl: "http://paseo.example", mode: "full-access",
      skills: undefined, bindHost: undefined, tlsCertFile: undefined, tlsKeyFile: undefined,
    };
    store.db.prepare("INSERT INTO settings (id, revision, data) VALUES (1, 1, ?)")
      .run(JSON.stringify(oldSettings));
    assert.deepEqual(store.settings().settings, fresh);
    const skill = { id: "code-analysis", name: "Code analysis", description: "Analyze source code.", tags: ["analysis"] };
    const settings = { ...store.settings().settings, enabled: true, skills: [skill] };
    assert.equal(settingsSchema.safeParse({ ...settings, skills: [skill, { ...skill, id: "CODE-ANALYSIS" }] }).success, false);
    assert.equal(settingsSchema.safeParse({ ...settings, skills: [{ ...skill, id: "coding" }] }).success, false);
    await service.apply(settings, null, () => store.saveSettings(settings, 1));
    assert.deepEqual(store.settings().settings, settings);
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

test("saved TLS settings replace a loopback listener and roll back if saving fails", async (t) => {
  if ((spawnSync("openssl", ["version"]).error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    t.skip("OpenSSL is required to generate the test certificate.");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "paseo-a2a-tls-test-"));
  const key = join(dir, "key.pem");
  const cert = join(dir, "cert.pem");
  const store = new Store(join(dir, "state.db"));
  const socket = createServer();
  const service = new HttpService(store, executor);
  try {
    await new Promise<void>((resolve) => socket.listen(0, "127.0.0.1", resolve));
    const address = socket.address();
    assert.ok(address && typeof address !== "string");
    await new Promise<void>((resolve) => socket.close(() => resolve()));
    const local = { ...defaultSettings, enabled: true, port: address.port };
    const settings = {
      ...local, bindHost: "0.0.0.0" as const, publicUrl: `https://127.0.0.1:${local.port}`,
    };
    const localOrigin = `http://127.0.0.1:${local.port}`;
    const localHealth = () => fetch(localOrigin + "/healthz", { headers: { connection: "close" } });
    await service.apply(local, null, () => store.saveSettings(local, 0));
    await assert.rejects(service.apply(settings), /Upload or generate a TLS PEM/);
    const pem = await generatePem(settings.publicUrl);
    const certificate = new X509Certificate(pem);
    assert.equal(certificate.checkIP("127.0.0.1"), "127.0.0.1");
    assert.equal(certificate.ca, false);
    assert.equal(validatePem(pem), pem);
    assert.throws(() => validatePem(certificate.toString()), /one unencrypted private key/);
    await assert.rejects(service.apply({ ...settings, publicUrl: "http://paseo.example" }, pem), /HTTPS client access URL/);
    await assert.rejects(service.apply(settings, "invalid"), /Could not load the A2A TLS/);
    assert.equal((await localHealth()).status, 200);

    const other = await generatePem("https://paseo.example");
    const otherCertificate = new X509Certificate(other);
    assert.equal(otherCertificate.checkHost("paseo.example"), "paseo.example");
    assert.equal(certificatePem(pem), certificate.toString());
    assert.equal(certificatePem(pem + otherCertificate.toString()), certificate.toString() + otherCertificate.toString());
    assert.throws(() => validatePem(certificate.toString() + other.slice(other.indexOf("-----BEGIN PRIVATE KEY-----"))),
      /invalid or do not match/);
    writeFileSync(cert, certificate.toString());
    writeFileSync(key, pem.slice(pem.indexOf("-----BEGIN PRIVATE KEY-----")), { mode: 0o600 });
    store.db.prepare("UPDATE settings SET data = json_set(data, '$.tlsCertFile', ?, '$.tlsKeyFile', ?)").run(cert, key);
    const legacy = store.settings();
    assert.deepEqual(legacy.settings, local);
    assert.equal(credentialPem(legacy.tls!), pem);
    const tls = { pem };
    await assert.rejects(service.apply(settings, pem, () => store.saveSettings(settings, 0, tls)), /Settings changed/);
    assert.equal((await localHealth()).status, 200);
    assert.deepEqual(store.settings().settings, local);
    await service.apply(settings, pem, () => store.saveSettings(settings, 1, tls));
    assert.deepEqual(store.settings().settings, settings);
    assert.deepEqual(store.settings().tls, tls);
    assert.equal(service.activePem, pem);
    assert.equal(service.cardUrl, settings.publicUrl + "/.well-known/agent-card.json");
    const card = await new Promise<{ supportedInterfaces: { url: string }[] }>((resolve, reject) => {
      httpsGet({
        host: "127.0.0.1", port: settings.port, path: "/.well-known/agent-card.json", ca: certificate.toString(),
      }, (res) => {
        let body = "";
        res.setEncoding("utf8").on("data", (chunk) => { body += chunk; });
        res.on("error", reject);
        res.on("end", () => {
          try {
            assert.equal(res.statusCode, 200);
            resolve(JSON.parse(body));
          } catch (error) { reject(error); }
        });
      }).on("error", reject);
    });
    assert.deepEqual(card.supportedInterfaces.map(({ url }) => url), [settings.publicUrl, settings.publicUrl]);
    await assert.rejects(localHealth());
    await service.apply(local, null, () => store.saveSettings(local, 2));
    assert.equal(service.activePem, null);
    assert.equal((await localHealth()).status, 200);
  } finally {
    if (socket.listening) socket.close();
    await service.close();
    store.close();
    rmSync(dir, { recursive: true });
  }
});

test("provider defaults never select full access or an unclassified mode", () => {
  const result = { provider: "codex", fetchedAt: "", requestId: "" };
  const full = { id: "full-access", label: "Full Access", colorTier: "dangerous" };
  const unknown = { id: "custom", label: "Custom mode" };
  const auto = { id: "auto", label: "Default Permissions", colorTier: "moderate" };
  assert.equal(defaultPermissionMode({ ...result, modes: [full, unknown, auto] }), "auto");
  assert.equal(defaultPermissionMode({ ...result, modes: [full, unknown] }), null);
});

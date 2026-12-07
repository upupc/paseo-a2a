import { readFileSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createPaseoClient } from "@getpaseo/client";
import { downloadTlsPem, getProviderOptions, getState, issueToken, listTokens, revokeToken, saveSettings } from "./shared/contracts";
import { Executor } from "./server/executor";
import { HttpService } from "./server/http";
import { defaultPermissionMode } from "./server/permissions";
import { Store } from "./server/store";
import { certificatePem, credentialPem, generatePem, validatePem } from "./server/tls";

function paseoPassword() {
  const path = process.env.PASEO_A2A_PASSWORD_FILE || join(homedir(), ".config/paseo/daemon-password");
  try { return readFileSync(path, "utf8").trim(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

export default function contribute(server: PluginServerContext) {
  const store = new Store();
  const url = new URL(process.env.PASEO_A2A_PASEO_URL || "ws://127.0.0.1:6767/ws");
  const password = paseoPassword();
  const paseo = createPaseoClient({
    url: url.href, password, connectTimeoutMs: 5000,
  });
  const http = new HttpService(store, new Executor(store, paseo, url, password));
  let error: string | null = null;
  let pending = Promise.resolve();
  const enqueue = <T>(run: () => Promise<T>) => {
    const result = pending.then(run);
    pending = result.then(() => {}, () => {});
    return result;
  };

  void paseo.connect().catch(() => {});
  void enqueue(async () => {
    try {
      const { settings, tls } = store.settings();
      await http.apply(settings, settings.enabled && tls ? credentialPem(tls) : null);
    }
    catch (failure) {
      error = failure instanceof Error ? failure.message : "A2A listener failed to start.";
      console.error(error);
    }
  });

  async function providerOptions(api: typeof paseo.providers, provider: string) {
    const [modelResult, modeResult] = await Promise.all([api.listModels(provider), api.listModes(provider)]);
    const models = modelResult.models ?? [];
    const modes = modeResult.error ? [] : modeResult.modes ?? [];
    return {
      models: models.map(({ id, label }) => ({ id, label })),
      modes: modes.map(({ id, label }) => ({ id, label })),
      defaultModel: models.find((model) => model.isDefault)?.id ?? models[0]?.id ?? null,
      defaultMode: defaultPermissionMode(modeResult),
    };
  }
  async function state(api: typeof paseo.providers) {
    const available = await api.listAvailable().catch(() => undefined);
    const providers = (available?.providers ?? []).filter((item) => item.available)
      .map(({ provider }) => ({ id: provider, label: provider }));
    const { settings, revision, tls } = store.settings();
    return { settings, revision, tlsConfigured: Boolean(tls), listening: http.listening, cardUrl: http.cardUrl, error, providers };
  }

  server.handle(getState, (_, ctx) => state(ctx.paseo.providers));
  server.handle(getProviderOptions, ({ provider }, ctx) => providerOptions(ctx.paseo.providers, provider));
  server.handle(saveSettings, ({ settings, revision, tlsChange }, ctx) => enqueue(async () => {
    const current = store.settings();
    if (revision !== current.revision) throw new Error("Settings changed on another client. Reload and try again.");
    const workspace = await realpath(settings.workspace);
    if (!(await stat(workspace)).isDirectory()) throw new Error("Select an existing workspace directory.");
    const old = current.settings;
    if (settings.enabled && (!old.enabled || old.provider !== settings.provider
      || old.model !== settings.model || old.mode !== settings.mode)) {
      const available = await providerOptions(ctx.paseo.providers, settings.provider);
      if (!available.models.some(({ id }) => id === settings.model)
        || !available.modes.some(({ id }) => id === settings.mode)) {
        throw new Error("Select a supported provider, model and permission mode.");
      }
    }
    const updated = {
      ...settings, workspace, skills: settings.skills ?? old.skills,
      bindHost: settings.bindHost ?? old.bindHost,
    };
    let tls = current.tls;
    if (tlsChange?.action === "upload") tls = { pem: validatePem(tlsChange.pem) };
    if (tlsChange?.action === "generate") tls = { pem: await generatePem(updated.publicUrl) };
    if (tlsChange?.action === "remove") tls = null;
    await http.apply(updated, updated.enabled && tls ? credentialPem(tls) : null,
      () => store.saveSettings(updated, revision, tls));
    error = null;
    return state(ctx.paseo.providers);
  }));
  server.handle(downloadTlsPem, () => {
    const active = http.activePem;
    if (active) return { pem: certificatePem(active) };
    const { tls } = store.settings();
    if (!tls) throw new Error("No TLS PEM is configured.");
    return { pem: certificatePem(credentialPem(tls)) };
  });
  server.handle(listTokens, () => store.devices());
  server.handle(issueToken, ({ name, rotate }) => ({ token: store.issue(name, rotate) }));
  server.handle(revokeToken, ({ name }) => ({ revoked: store.revoke(name) }));
  return async () => {
    await pending;
    await http.close();
    await paseo.close();
    store.close();
  };
}

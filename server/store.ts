import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ListTasksRequest, Task } from "@a2a-js/sdk";
import { InMemoryTaskStore, type ServerCallContext, type TaskStore } from "@a2a-js/sdk/server";
import { defaultListenerFields, settingsSchema, type Settings } from "../shared/contracts";
import type { TlsCredential } from "./tls";

const harnessWorkspace = join(homedir(), "workspace", "harness-env");
const settingsVersion = 1;
const defaultCodexMode = "auto";
export const defaultSettings: Settings = {
  enabled: false, port: 18765, publicUrl: "", workspace: existsSync(harnessWorkspace) ? harnessWorkspace : homedir(),
  ...defaultListenerFields,
  provider: "codex", model: "gpt-6.2-sol", mode: defaultCodexMode, skills: [],
};

export function databasePath() {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  const path = process.env.PASEO_A2A_DB || join(home, "paseo-a2a", "state.db");
  if (!isAbsolute(path)) throw new Error("The plugin data path must be absolute.");
  return path;
}

export function tokenDigest(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

type Session = { agent_id: string | null; legacy_thread: string | null };

export class Store implements TaskStore {
  readonly db: DatabaseSync;

  constructor(path = databasePath()) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, "a", 0o600));
    chmodSync(path, 0o600);
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout=3000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS devices (name TEXT PRIMARY KEY COLLATE NOCASE, digest TEXT UNIQUE NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (
        owner TEXT NOT NULL, context_id TEXT NOT NULL, agent_id TEXT, legacy_thread TEXT,
        PRIMARY KEY(owner, context_id)
      );
      CREATE TABLE IF NOT EXISTS tasks (
        tenant TEXT NOT NULL, owner TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY(tenant, owner, id)
      );
    `);
  }

  settings() {
    const row = this.db.prepare("SELECT revision,data FROM settings WHERE id=1").get();
    if (!row) return { revision: 0, settings: { ...defaultSettings }, tls: null };
    const data = JSON.parse(String(row.data));
    // Older settings could inherit an enabled listener and full access from the previous defaults.
    const settings = data.version === undefined
      ? { ...data, enabled: false, publicUrl: "", mode: data.provider === "codex" ? defaultCodexMode : "" }
      : data;
    const tls: TlsCredential | null = typeof data.tlsPem === "string" && data.tlsPem
      ? { pem: data.tlsPem }
      : typeof data.tlsCertFile === "string" && typeof data.tlsKeyFile === "string" && data.tlsCertFile && data.tlsKeyFile
        ? { certFile: data.tlsCertFile, keyFile: data.tlsKeyFile }
        : null;
    return { revision: Number(row.revision), settings: settingsSchema.parse(settings), tls };
  }

  saveSettings(settings: Settings, revision: number, tls: TlsCredential | null = null) {
    const credentials = !tls ? {} : "pem" in tls ? { tlsPem: tls.pem }
      : { tlsCertFile: tls.certFile, tlsKeyFile: tls.keyFile };
    const result = this.db.prepare(`
      INSERT INTO settings(id,revision,data) SELECT 1,1,? WHERE ?=0 OR EXISTS(SELECT 1 FROM settings WHERE id=1)
      ON CONFLICT(id) DO UPDATE SET revision=settings.revision+1,data=excluded.data WHERE settings.revision=?
    `).run(JSON.stringify({ ...settings, ...credentials, version: settingsVersion }), revision, revision);
    if (!result.changes) throw new Error("Settings changed on another client. Reload and try again.");
  }

  devices() {
    return this.db.prepare("SELECT name,created_at AS createdAt FROM devices ORDER BY name").all() as
      { name: string; createdAt: string }[];
  }

  issue(name: string, rotate: boolean) {
    const existing = this.db.prepare("SELECT name FROM devices WHERE name=?").get(name);
    if (Boolean(existing) !== rotate) {
      throw new Error(existing ? "This device already has a token. Use Rotate." : "Device not found.");
    }
    const token = "pa2a_" + randomBytes(32).toString("base64url");
    this.db.prepare(`
      INSERT INTO devices (name,digest,created_at) VALUES (?,?,?)
      ON CONFLICT(name) DO UPDATE SET digest=excluded.digest, created_at=excluded.created_at
    `).run(String(existing?.name ?? name), tokenDigest(token), new Date().toISOString());
    return token;
  }

  revoke(name: string) {
    return Boolean(this.db.prepare("DELETE FROM devices WHERE name=?").run(name).changes);
  }

  caller(token: string) {
    const row = this.db.prepare("SELECT name FROM devices WHERE digest=?").get(tokenDigest(token));
    return row ? String(row.name).toLowerCase() : undefined;
  }

  session(owner: string, context: string) {
    return this.db.prepare("SELECT agent_id,legacy_thread FROM sessions WHERE owner=? AND context_id=?")
      .get(owner, context) as Session | undefined;
  }

  saveSession(owner: string, context: string, agentId: string) {
    this.db.prepare(`
      INSERT INTO sessions(owner,context_id,agent_id) VALUES(?,?,?)
      ON CONFLICT(owner,context_id) DO UPDATE SET agent_id=excluded.agent_id WHERE sessions.agent_id IS NULL
    `).run(owner, context, agentId);
  }

  async save(task: Task, context: ServerCallContext) {
    this.db.prepare(`
      INSERT INTO tasks(tenant,owner,id,data) VALUES(?,?,?,?)
      ON CONFLICT(tenant,owner,id) DO UPDATE SET data=excluded.data
    `).run(context.tenant ?? "", ownerOf(context), task.id, JSON.stringify(task));
  }

  async load(id: string, context: ServerCallContext) {
    const row = this.db.prepare("SELECT data FROM tasks WHERE tenant=? AND owner=? AND id=?")
      .get(context.tenant ?? "", ownerOf(context), id);
    return row ? JSON.parse(String(row.data)) as Task : undefined;
  }

  async list(params: ListTasksRequest, context: ServerCallContext) {
    const local = new InMemoryTaskStore();
    const rows = this.db.prepare("SELECT data FROM tasks WHERE tenant=? AND owner=?")
      .all(context.tenant ?? "", ownerOf(context));
    for (const row of rows) await local.save(JSON.parse(String(row.data)) as Task, context);
    return local.list(params, context);
  }

  close() { this.db.close(); }
}

function ownerOf(context: ServerCallContext) {
  const owner = context.user?.userName;
  if (!context.user?.isAuthenticated || !owner) throw new Error("An authenticated A2A caller is required.");
  return owner;
}

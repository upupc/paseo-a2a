import { DatabaseSync } from "node:sqlite";
import { isAbsolute } from "node:path";
import { Store } from "../server/store";

const path = process.argv[2];
if (!path || !isAbsolute(path)) throw new Error("Supply the absolute path to the old server.db.");
const names = process.argv.slice(3);
if (names.length === 0) throw new Error("Supply the names of the devices to migrate.");

const old = new DatabaseSync(path, { readOnly: true });
const store = new Store();
try {
  store.db.exec("BEGIN IMMEDIATE");
  let devices = 0;
  let sessions = 0;
  for (const name of names) {
    const credential = old.prepare(`
      SELECT p.name,t.hash,CAST(t.created / 1000000 AS INTEGER) AS created_ms
      FROM pairings p JOIN tokens t ON t.pairing=p.name
      WHERE p.name=? COLLATE NOCASE AND p.role='member'
      ORDER BY t.created DESC LIMIT 1
    `).get(name);
    if (!credential || !/^[a-f0-9]{64}$/.test(String(credential.hash))) {
      throw new Error("No matching member credential for " + name);
    }
    const device = String(credential.name);
    devices += Number(store.db.prepare("INSERT OR IGNORE INTO devices (name,digest,created_at) VALUES(?,?,?)").run(
      device, String(credential.hash), new Date(Number(credential.created_ms)).toISOString(),
    ).changes);
    const rows = old.prepare("SELECT context_id,session_id FROM sessions WHERE agent_key=?").all("user:pair:" + device);
    for (const row of rows) {
      const id = String(row.session_id);
      if (!/^(?:paseo:)?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) {
        throw new Error("An existing session identifier has an unexpected format.");
      }
      sessions += Number(store.db.prepare(
        "INSERT OR IGNORE INTO sessions (owner,context_id,agent_id,legacy_thread) VALUES(?,?,?,?)",
      ).run(device.toLowerCase(), String(row.context_id), id.startsWith("paseo:") ? id.slice(6) : null,
        id.startsWith("paseo:") ? null : id).changes);
    }
  }
  store.db.exec("COMMIT");
  console.log(`Imported ${devices} device credentials and ${sessions} session mappings.`);
} catch (error) {
  store.db.exec("ROLLBACK");
  throw error;
} finally {
  old.close();
  store.close();
}

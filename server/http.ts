import { createServer, type Server } from "node:http";
import { setTimeout, clearTimeout } from "node:timers";
import express from "express";
import { A2A_PROTOCOL_VERSION, AgentCard } from "@a2a-js/sdk";
import { DefaultRequestHandler, type AgentExecutor } from "@a2a-js/sdk/server";
import { jsonRpcHandler, restHandler, type UserBuilder } from "@a2a-js/sdk/server/express";
import type { Store } from "./store";
import type { AgentSkill, Settings } from "../shared/contracts";

const cardPath = "/.well-known/agent-card.json";

export function cardFor(origin: string, configuredSkills: AgentSkill[] = []): AgentCard {
  return {
    name: "Paseo A2A",
    description: "Run a coding agent on this Paseo host.",
    provider: undefined,
    version: "0.1.0",
    supportedInterfaces: (["JSONRPC", "HTTP+JSON"] as const).map((protocolBinding) => ({
      url: origin, protocolBinding, tenant: "", protocolVersion: A2A_PROTOCOL_VERSION,
    })),
    capabilities: { streaming: true, pushNotifications: false, extendedAgentCard: false, extensions: [] },
    securitySchemes: { bearer: { scheme: { $case: "httpAuthSecurityScheme", value: {
      scheme: "Bearer", bearerFormat: "", description: "Device token generated in Paseo.",
    } } } },
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
    skills: [
      { id: "coding", name: "Coding agent", description: "Run a task using the configured Paseo provider.", tags: ["coding"] },
      ...configuredSkills,
    ].map((skill) => ({
      ...skill, examples: [], inputModes: ["text/plain"], outputModes: ["text/plain"], securityRequirements: [],
    })),
    defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"], documentationUrl: "", signatures: [],
  };
}

export class HttpService {
  private server?: Server;
  private settings?: Settings;
  private readonly app = express();
  private readonly pending = new Set<Promise<void>>();

  constructor(store: Store, executor: AgentExecutor) {
    const app = this.app;
    app.disable("x-powered-by");
    const handler = new DefaultRequestHandler(cardFor("http://127.0.0.1:18765"), store, executor);
    const callers = new WeakMap<object, string>();
    const userBuilder: UserBuilder = async (req) => ({ isAuthenticated: true, userName: callers.get(req)! });
    app.get(cardPath, (req, res) => {
      const configured = this.settings?.publicUrl;
      let origin: string;
      try {
        origin = new URL(configured || "http://" + req.get("host")).origin;
      } catch {
        res.sendStatus(400);
        return;
      }
      if (origin === "http://undefined") {
        res.sendStatus(400);
        return;
      }
      res.json(AgentCard.toJSON(cardFor(origin, this.settings?.skills)));
    });
    app.get("/healthz", (_req, res) => { res.json({ status: "ok" }); });
    app.use((req, res, next) => {
      const token = /^Bearer ([A-Za-z0-9._~-]+)$/i.exec(req.get("authorization") ?? "")?.[1];
      const caller = token && store.caller(token);
      if (!caller) {
        res.set("WWW-Authenticate", "Bearer").status(401).json({ error: "A valid device token is required." });
        return;
      }
      callers.set(req, caller);
      next();
    });
    app.post("/", jsonRpcHandler({ requestHandler: handler, userBuilder }));
    app.use(restHandler({ requestHandler: handler, userBuilder }));
  }

  get listening() { return Boolean(this.server?.listening); }
  get cardUrl() {
    if (!this.listening || !this.settings) return null;
    return new URL(cardPath, this.settings.publicUrl || "http://127.0.0.1:" + this.settings.port).href;
  }

  async apply(settings: Settings, persist = () => {}) {
    const previous = this.server;
    let next = previous;
    if (!settings.enabled) next = undefined;
    else if (!previous || settings.port !== this.settings?.port) {
      next = createServer(this.app);
      await new Promise<void>((resolve, reject) => {
        next!.once("error", reject);
        next!.listen(settings.port, "0.0.0.0", () => {
          next!.off("error", reject);
          resolve();
        });
      });
    }
    try {
      persist();
    } catch (error) {
      if (next && next !== previous) await this.closeServer(next);
      throw error;
    }
    this.settings = settings;
    this.server = next;
    if (previous && previous !== next) void this.closeServer(previous);
  }

  private closeServer(server: Server) {
    const closed = new Promise<void>((resolve) => {
      const timer = setTimeout(() => server.closeAllConnections(), 5000);
      server.close(() => { clearTimeout(timer); resolve(); });
    });
    this.pending.add(closed);
    void closed.then(() => this.pending.delete(closed));
    return closed;
  }

  async close() {
    const current = this.server;
    this.server = undefined;
    if (current) void this.closeServer(current);
    await Promise.all(this.pending);
  }
}

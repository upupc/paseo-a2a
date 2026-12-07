import { createServer as createHttpServer, type RequestListener, type Server } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { setTimeout, clearTimeout } from "node:timers";
import express from "express";
import { A2A_PROTOCOL_VERSION, AgentCard } from "@a2a-js/sdk";
import { DefaultRequestHandler, type AgentExecutor } from "@a2a-js/sdk/server";
import { jsonRpcHandler, restHandler, type UserBuilder } from "@a2a-js/sdk/server/express";
import type { Store } from "./store";
import type { AgentSkill, Settings } from "../shared/contracts";

const cardPath = "/.well-known/agent-card.json";
const loopback = "127.0.0.1";
type Listener = Server | HttpsServer;

function listenerOrigin(settings: Settings, pem: string | null) {
  if (!pem) {
    if (settings.bindHost !== loopback) throw new Error("Upload or generate a TLS PEM to bind to 0.0.0.0.");
    const origin = new URL(settings.publicUrl || `http://${loopback}:${settings.port}`);
    if (origin.protocol !== "http:" || ![loopback, "localhost"].includes(origin.hostname)) {
      throw new Error("Enter a loopback HTTP client URL or configure a TLS PEM.");
    }
    return origin.origin;
  }
  if (!settings.publicUrl || new URL(settings.publicUrl).protocol !== "https:") {
    throw new Error("Enter the HTTPS client access URL for this TLS listener.");
  }
  return new URL(settings.publicUrl).origin;
}

function createTlsListener(handleRequest: RequestListener, pem: string) {
  try {
    return createHttpsServer({
      cert: pem, key: pem, minVersion: "TLSv1.2",
    }, handleRequest);
  } catch {
    throw new Error("Could not load the A2A TLS certificate and private key.");
  }
}

export function cardFor(origin: string, configuredSkills: AgentSkill[] = []): AgentCard {
  return {
    name: "Paseo A2A",
    description: "Run a coding agent on this Paseo host.",
    provider: undefined,
    version: "0.1.1",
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
  private server?: Listener;
  private settings?: Settings;
  private origin?: string;
  private pem: string | null = null;
  private readonly app = express();
  private readonly pending = new Set<Promise<void>>();

  constructor(store: Store, executor: AgentExecutor) {
    const app = this.app;
    app.disable("x-powered-by");
    const handler = new DefaultRequestHandler(cardFor("http://127.0.0.1:18765"), store, executor);
    const callers = new WeakMap<object, string>();
    const userBuilder: UserBuilder = async (req) => ({ isAuthenticated: true, userName: callers.get(req)! });
    app.get(cardPath, (_req, res) => {
      res.json(AgentCard.toJSON(cardFor(this.origin!, this.settings?.skills)));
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
  get activePem() { return this.listening ? this.pem : null; }
  get cardUrl() {
    return this.listening && this.origin ? new URL(cardPath, this.origin).href : null;
  }

  async apply(settings: Settings, pem: string | null = null, persist = () => {}) {
    const origin = settings.enabled ? listenerOrigin(settings, pem) : undefined;
    const previous = this.server;
    const previousSettings = this.settings;
    let next = previous;
    if (!origin) next = undefined;
    else if (!previous?.listening || settings.port !== previousSettings?.port
      || settings.bindHost !== previousSettings.bindHost || pem !== this.pem) {
      const handleRequest: RequestListener = (req, res) => {
        if (this.server !== server) {
          res.writeHead(503).end();
          return;
        }
        this.app(req, res);
      };
      const server: Listener = pem
        ? createTlsListener(handleRequest, pem)
        : createHttpServer(handleRequest);
      next = server;
    }
    // A wildcard and loopback listener cannot share a port. Keep the previous server available for rollback.
    const replaceOnSamePort = Boolean(previous?.listening && next && next !== previous
      && settings.port === previousSettings?.port);
    if (replaceOnSamePort && previous) {
      this.server = undefined;
      await this.closeServer(previous);
    }
    try {
      if (next && next !== previous) await this.listen(next, settings);
      persist();
    } catch (error) {
      if (next?.listening && next !== previous) await this.closeServer(next);
      if (replaceOnSamePort && previous && previousSettings) {
        try {
          await this.listen(previous, previousSettings);
          this.server = previous;
        } catch {
          throw new Error("Could not apply the new listener settings or restore the previous listener.");
        }
      }
      throw error;
    }
    this.settings = settings;
    this.origin = origin;
    this.pem = origin ? pem : null;
    this.server = next;
    if (previous?.listening && previous !== next) void this.closeServer(previous);
  }

  private listen(server: Listener, { port, bindHost }: Settings) {
    return new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, bindHost, () => {
        server.off("error", reject);
        resolve();
      });
    });
  }

  private closeServer(server: Listener) {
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
    this.origin = undefined;
    this.pem = null;
    if (current) void this.closeServer(current);
    await Promise.all(this.pending);
  }
}

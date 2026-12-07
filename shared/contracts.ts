import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const agentSkillSchema = z.object({
  id: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "Use letters, numbers, dots, underscores, or hyphens.")
    .refine((id) => id.toLowerCase() !== "coding", "The coding skill ID is reserved."),
  name: z.string().trim().min(1, "Enter a name."),
  description: z.string().trim().min(1, "Enter a description."),
  tags: z.array(z.string().trim().min(1)),
});
export type AgentSkill = z.infer<typeof agentSkillSchema>;
const skillsSchema = z.array(agentSkillSchema).refine(
  (skills) => new Set(skills.map(({ id }) => id.toLowerCase())).size === skills.length,
  "Skill IDs must be unique.",
);

export const bindHosts = ["127.0.0.1", "0.0.0.0"] as const;
const listenerFields = z.object({
  bindHost: z.enum(bindHosts),
});
export const defaultListenerFields = { bindHost: bindHosts[0] };
export const maxPemSize = 128 * 1024;
const tlsChangeSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("upload"), pem: z.string().min(1).max(maxPemSize) }),
  z.object({ action: z.literal("generate") }),
  z.object({ action: z.literal("remove") }),
]);
export type TlsChange = z.infer<typeof tlsChangeSchema>;

export const settingsSchema = z.object({
  enabled: z.boolean(),
  port: z.number().int().min(1).max(65535),
  bindHost: listenerFields.shape.bindHost.default(defaultListenerFields.bindHost),
  publicUrl: z.string().trim().refine((value) => {
    if (!value) return true;
    try {
      const url = new URL(value);
      return ["http:", "https:"].includes(url.protocol) && url.hostname !== "0.0.0.0"
        && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash;
    } catch { return false; }
  }, "Enter an HTTP or HTTPS origin."),
  workspace: z.string().trim().startsWith("/"),
  provider: z.string().trim().min(1),
  model: z.string().trim().min(1),
  mode: z.string().trim(),
  skills: skillsSchema.default([]),
});
export type Settings = z.infer<typeof settingsSchema>;
const options = z.object({ id: z.string(), label: z.string() });
const state = z.object({
  settings: settingsSchema, revision: z.number(), listening: z.boolean(),
  cardUrl: z.string().nullable(), error: z.string().nullable(), providers: z.array(options), tlsConfigured: z.boolean(),
});
export const getProviderOptions = defineRpc({
  name: "provider.options", input: z.object({ provider: z.string().min(1) }),
  output: z.object({
    models: z.array(options), modes: z.array(options),
    defaultModel: z.string().nullable(), defaultMode: z.string().nullable(),
  }),
});
const name = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
const device = z.object({ name, createdAt: z.string() });
export const getState = defineRpc({ name: "state.get", input: z.object({}), output: state });
export const saveSettings = defineRpc({
  name: "state.save",
  input: z.object({
    settings: settingsSchema.extend({ ...listenerFields.partial().shape, skills: skillsSchema.optional() }),
    revision: z.number(),
    tlsChange: tlsChangeSchema.optional(),
  }),
  output: state,
});
export const downloadTlsPem = defineRpc({
  name: "tls.download", input: z.object({}), output: z.object({ pem: z.string() }),
});
export const listTokens = defineRpc({ name: "tokens.list", input: z.object({}), output: z.array(device) });
export const issueToken = defineRpc({
  name: "tokens.issue", input: z.object({ name, rotate: z.boolean() }), output: z.object({ token: z.string() }),
});
export const revokeToken = defineRpc({
  name: "tokens.revoke", input: z.object({ name }), output: z.object({ revoked: z.boolean() }),
});

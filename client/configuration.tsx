import { useEffect, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { copyText, Icon, Modal, ScrollView, SettingsSelect, SettingsSwitch, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { agentSkillSchema, bindHosts, downloadTlsPem, getProviderOptions, getState, issueToken, listTokens, revokeToken, saveSettings, type AgentSkill, type TlsChange } from "../shared/contracts";
import { pickPemFile, saveCertificateFile } from "./pem-file";

type Colors = PluginSurfaceProps["theme"]["colors"];
type RuntimeState = Awaited<ReturnType<ReturnType<typeof useStateRpc>>>;
type Device = { name: string; createdAt: string };
type ProviderOptions = { models: Choice[]; modes: Choice[] };
type Choice = { id: string; label: string };
type DeviceAction = { name: string; action: "rotate" | "revoke" };
type Operation = "refresh" | "save" | "provider" | "token" | "pem";
type SkillEditor = { index: number | null; fields: Omit<AgentSkill, "tags"> & { tags: string } };
type SkillErrors = Partial<Record<keyof AgentSkill, string>>;
const bindHostOptions = bindHosts.map((host) => ({ value: host, label: host }));

function useStateRpc() { return useRpc(getState); }

function choices(selected: string, options: Choice[]) {
  const values = options.map(({ id, label }) => ({ value: id, label }));
  return values.some(({ value }) => value === selected) ? values
    : [{ value: selected, label: selected || "Select a permission mode" }, ...values];
}

function Action({ colors, label, accessibilityLabel = label, icon, variant = "secondary", disabled, onPress }: {
  colors: Colors;
  label: string;
  accessibilityLabel?: string;
  icon?: string;
  variant?: "primary" | "secondary" | "danger";
  disabled?: boolean;
  onPress: () => void;
}) {
  const foreground = variant === "primary" ? colors.accentForeground
    : variant === "danger" ? colors.statusDanger : colors.foreground;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel} disabled={disabled}
      accessibilityState={{ disabled }} onPress={onPress}
      style={({ pressed }) => [styles.button, {
        backgroundColor: variant === "primary" ? colors.accent : pressed ? colors.surface2 : colors.surface0,
        borderColor: variant === "primary" ? colors.accent : colors.border,
        opacity: disabled ? 0.46 : pressed ? 0.78 : 1,
      }]}>
      {icon && <Icon name={icon} size={15} color={foreground} />}
      <Text style={[styles.actionText, { color: foreground }]}>{label}</Text>
    </Pressable>
  );
}

function Panel({ colors, title, icon, children }: {
  colors: Colors; title: string; icon: string; children: ReactNode;
}) {
  return (
    <View style={[styles.panel, { backgroundColor: colors.surface0, borderColor: colors.border }]}>
      <View style={styles.panelHeader}>
        <Icon name={icon} size={19} color={colors.foregroundMuted} />
        <Text accessibilityRole="header" style={[styles.heading, { color: colors.foreground }]}>{title}</Text>
      </View>
      {children}
    </View>
  );
}

function Field({ colors, label, value, onChangeText, placeholder, disabled, error, numeric, multiline }: {
  colors: Colors; label: string; value: string; onChangeText: (value: string) => void;
  placeholder?: string; disabled?: boolean; error?: string; numeric?: boolean; multiline?: boolean;
}) {
  const [focused, setFocused] = useState(false);
  return (
    <View style={styles.field}>
      <Text style={[styles.label, { color: colors.foreground }]}>{label}</Text>
      <TextInput accessibilityLabel={label} value={value} onChangeText={onChangeText} editable={!disabled}
        placeholder={placeholder} placeholderTextColor={colors.foregroundMuted} autoCapitalize="none"
        autoCorrect={false} keyboardType={numeric ? "number-pad" : "default"} multiline={multiline}
        onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
        style={[styles.input, multiline && styles.textArea, { color: colors.foreground, backgroundColor: colors.surface0,
          borderColor: error ? colors.statusDanger : focused ? colors.accent : colors.border }]} />
      {error && <Text style={[styles.caption, { color: colors.statusDanger }]}>{error}</Text>}
    </View>
  );
}

export function Configuration({ theme, layout }: PluginSurfaceProps) {
  const { colors } = theme;
  const toast = useToast();
  const load = useStateRpc();
  const save = useRpc(saveSettings);
  const download = useRpc(downloadTlsPem);
  const loadProvider = useRpc(getProviderOptions);
  const list = useRpc(listTokens);
  const issue = useRpc(issueToken);
  const revoke = useRpc(revokeToken);
  const [runtime, setRuntime] = useState<RuntimeState>();
  const [devices, setDevices] = useState<Device[]>([]);
  const [draft, setDraft] = useState<RuntimeState["settings"]>();
  const [options, setOptions] = useState<ProviderOptions>({ models: [], modes: [] });
  const [port, setPort] = useState("");
  const [tlsChange, setTlsChange] = useState<TlsChange>();
  const [deviceName, setDeviceName] = useState("");
  const [token, setToken] = useState<{ name: string; value: string }>();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState<Operation | null>("refresh");
  const [pending, setPending] = useState<DeviceAction>();
  const [skillEditor, setSkillEditor] = useState<SkillEditor>();
  const [skillErrors, setSkillErrors] = useState<SkillErrors>({});
  const [width, setWidth] = useState(0);
  const wide = !layout.compact && width >= 740;
  const dirty = Boolean(runtime && draft &&
    (tlsChange || JSON.stringify(draft) !== JSON.stringify(runtime.settings) || port !== String(runtime.settings.port)));
  const invalidPort = port.length > 0 && (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535);
  const hasTls = tlsChange ? tlsChange.action !== "remove" : runtime?.tlsConfigured;
  const needsTls = draft && (draft.bindHost === "0.0.0.0" || /^https:/i.test(draft.publicUrl.trim()) || hasTls);
  const canTransferPem = layout.platform === "web" && typeof document !== "undefined";

  function update(state: RuntimeState) {
    setRuntime(state);
    setDraft(state.settings);
    setPort(String(state.settings.port));
    setTlsChange(undefined);
  }

  async function perform(operation: Operation, action: () => Promise<void>) {
    setBusy(operation);
    setMessage("");
    try { await action(); }
    catch (error) { setMessage(error instanceof Error ? error.message : "Operation failed."); }
    finally { setBusy(null); }
  }

  async function refresh() {
    const [state, entries] = await Promise.all([load({}), list({})]);
    update(state);
    setDevices(entries);
    setOptions(await loadProvider({ provider: state.settings.provider }));
  }
  useEffect(() => { void perform("refresh", refresh); }, [load, list, loadProvider]);

  async function copy(value: string, label: string) {
    try {
      await copyText(value);
      toast.show(label + " copied", { variant: "success" });
    } catch { toast.error("Could not copy " + label.toLowerCase()); }
  }

  async function create(name: string, rotate: boolean) {
    setToken(undefined);
    const result = await issue({ name, rotate });
    setToken({ name, value: result.token });
    if (!rotate) setDeviceName("");
    setPending(undefined);
    setDevices(await list({}));
  }

  function openSkillEditor(index: number | null, skill?: AgentSkill) {
    setSkillErrors({});
    setSkillEditor({
      index,
      fields: { id: skill?.id ?? "", name: skill?.name ?? "", description: skill?.description ?? "",
        tags: skill?.tags.join(", ") ?? "" },
    });
  }

  function editSkillField(field: keyof AgentSkill, value: string) {
    setSkillErrors((errors) => ({ ...errors, [field]: undefined }));
    setSkillEditor((editor) => editor && { ...editor, fields: { ...editor.fields, [field]: value } });
  }

  function applySkillEdit() {
    if (!draft || !skillEditor) return;
    const { index, fields } = skillEditor;
    const result = agentSkillSchema.safeParse({
      ...fields,
      tags: [...new Set(fields.tags.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean))],
    });
    if (!result.success) {
      const errors = result.error.flatten().fieldErrors;
      setSkillErrors({ id: errors.id?.[0], name: errors.name?.[0], description: errors.description?.[0] });
      return;
    }

    const skill = result.data;
    if (draft.skills.some((existing, position) => position !== index && existing.id.toLowerCase() === skill.id.toLowerCase())) {
      setSkillErrors({ id: "A skill with this ID already exists." });
      return;
    }
    const skills = index === null ? [...draft.skills, skill]
      : draft.skills.map((existing, position) => position === index ? skill : existing);
    setDraft({ ...draft, skills });
    setSkillEditor(undefined);
  }

  const statusLabel = runtime?.listening ? "Listening" : runtime?.error ? "Unavailable" : "Stopped";
  const statusColor = runtime?.listening ? colors.statusSuccess : runtime?.error ? colors.statusDanger : colors.foregroundMuted;

  return (
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: layout.compact ? 12 : 16 }}>
      <View style={styles.content} onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>
        <View style={[styles.statusPanel, { backgroundColor: colors.surface1, borderColor: colors.border }]}>
          <View style={styles.line}>
            <View style={styles.statusHeader}>
              <Icon name="Radio" size={20} color={colors.foreground} />
              <Text accessibilityRole="header" style={[styles.heading, { color: colors.foreground }]}>A2A connection</Text>
              {runtime && <View style={[styles.status, { backgroundColor: colors.surface0, borderColor: colors.border }]}>
                <View style={[styles.dot, { backgroundColor: statusColor }]} />
                <Text style={[styles.caption, { color: colors.foreground }]}>{statusLabel}</Text>
              </View>}
            </View>
            <Action colors={colors} label="Refresh" icon="RefreshCw" disabled={Boolean(busy) || dirty}
              onPress={() => void perform("refresh", refresh)} />
          </View>
          {!runtime && busy === "refresh" && <ActivityIndicator color={colors.accent} />}
          {runtime?.cardUrl && <View style={[styles.endpoint, { backgroundColor: colors.surface0, borderColor: colors.border }]}>
            <View style={styles.grow}>
              <Text style={[styles.caption, { color: colors.foregroundMuted }]}>Agent Card URL</Text>
              <Text selectable style={[styles.url, { color: colors.foreground }]}>{runtime.cardUrl}</Text>
            </View>
            <Action colors={colors} label="Copy URL" icon="Copy" onPress={() => void copy(runtime.cardUrl!, "URL")} />
          </View>}
          {runtime?.error && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{runtime.error}</Text>}
        </View>
        {message ? (
          <View style={[styles.notice, { backgroundColor: colors.surface1, borderColor: colors.statusDanger }]}>
            <Icon name="CircleAlert" size={17} color={colors.statusDanger} />
            <Text accessibilityRole="alert" style={[styles.grow, { color: colors.foreground }]}>{message}</Text>
          </View>
        ) : null}
        {runtime && draft && <>
          <View style={[styles.settingsGrid, wide && { flexDirection: "row" }]}>
            <Panel colors={colors} title="Listener" icon="Network">
              <SettingsSwitch label="Enable listener" value={draft.enabled} disabled={Boolean(busy)}
                onValueChange={(enabled) => setDraft({ ...draft, enabled })} />
              <View style={[styles.selects, { backgroundColor: colors.surface1, borderColor: colors.border }]}>
                <SettingsSelect label="Bind address" value={draft.bindHost} options={bindHostOptions}
                  disabled={Boolean(busy)} onValueChange={(value) => {
                    const bindHost = bindHosts.find((host) => host === value);
                    if (bindHost) setDraft({ ...draft, bindHost });
                  }} />
              </View>
              <Field colors={colors} label="Port" value={port} onChangeText={setPort} numeric disabled={Boolean(busy)}
                error={invalidPort ? "Enter a port from 1 to 65535." : undefined} />
              <Field colors={colors} label="Client access URL" value={draft.publicUrl}
                placeholder={needsTls ? "https://a2a.example.com:18765" : "Default: loopback"}
                onChangeText={(publicUrl) => setDraft({ ...draft, publicUrl })} disabled={Boolean(busy)} />
              <Text style={[styles.label, { color: colors.foreground }]}>TLS PEM</Text>
              <Text style={[styles.caption, { color: colors.foregroundMuted }]}>
                {tlsChange?.action === "generate" ? "A self-signed certificate will be generated on save using the HTTPS client URL."
                  : tlsChange?.action === "upload" ? "PEM selected. Save changes to apply it."
                  : tlsChange?.action === "remove" ? "The saved PEM will be removed on save."
                  : runtime.tlsConfigured ? "TLS PEM configured."
                  : "Upload a certificate and private key in one PEM or generate a self-signed certificate."}
              </Text>
              <View style={styles.actions}>
                {canTransferPem && <Action colors={colors} label="Upload PEM" icon="Upload" disabled={Boolean(busy)}
                  onPress={() => void perform("pem", async () => {
                    const pem = await pickPemFile();
                    if (pem !== undefined) setTlsChange({ action: "upload", pem });
                  })} />}
                <Action colors={colors} label="Generate PEM" disabled={Boolean(busy)}
                  onPress={() => setTlsChange({ action: "generate" })} />
                {canTransferPem && runtime.tlsConfigured &&
                  <Action colors={colors} label="Download certificate" icon="Download" disabled={Boolean(busy)}
                    onPress={() => void perform("pem", async () => saveCertificateFile((await download({})).pem))} />}
                {hasTls && <Action colors={colors} label="Remove PEM" disabled={Boolean(busy)}
                  onPress={() => setTlsChange(runtime.tlsConfigured ? { action: "remove" } : undefined)} />}
              </View>
              {!canTransferPem && <Text style={[styles.caption, { color: colors.foregroundMuted }]}>
                Use Paseo Web to upload a PEM or download the certificate.
              </Text>}
            </Panel>
            <Panel colors={colors} title="Agent defaults" icon="Bot">
              <Field colors={colors} label="Workspace directory" value={draft.workspace} disabled={Boolean(busy)}
                onChangeText={(workspace) => setDraft({ ...draft, workspace })} />
              <View style={[styles.selects, { backgroundColor: colors.surface1, borderColor: colors.border }]}>
                <SettingsSelect label="Provider" value={draft.provider} options={choices(draft.provider, runtime.providers)}
                  disabled={Boolean(busy)} onValueChange={(provider) => void perform("provider", async () => {
                    const result = await loadProvider({ provider });
                    if (!result.defaultModel) throw new Error("This provider has no selectable model.");
                    setOptions(result);
                    setDraft({ ...draft, provider, model: result.defaultModel, mode: result.defaultMode ?? "" });
                  })} />
                <SettingsSelect label="Model" value={draft.model} options={choices(draft.model, options.models)}
                  disabled={Boolean(busy)} onValueChange={(model) => setDraft({ ...draft, model })} />
                <SettingsSelect label="Permissions" value={draft.mode} options={choices(draft.mode, options.modes)}
                  disabled={Boolean(busy)} onValueChange={(mode) => setDraft({ ...draft, mode })} />
              </View>
            </Panel>
          </View>
          <Panel colors={colors} title="Agent Card skills" icon="List">
            <View style={styles.line}>
              <Text style={[styles.caption, styles.grow, { color: colors.foregroundMuted }]}>
                Skills listed on the public Agent Card after you save changes.
              </Text>
              <Action colors={colors} label="Add skill" icon="Plus" disabled={Boolean(busy)}
                onPress={() => openSkillEditor(null)} />
            </View>
            {draft.skills.length === 0 && <Text style={[styles.caption, { color: colors.foregroundMuted }]}>
              No custom skills added.
            </Text>}
            {draft.skills.map((skill, index) => (
              <View key={skill.id} style={[styles.device, { borderColor: colors.border }]}>
                <View style={styles.line}>
                  <View style={[styles.skillInfo, styles.grow]}>
                    <Text style={[styles.label, { color: colors.foreground }]}>{skill.name}</Text>
                    <Text style={[styles.caption, { color: colors.foregroundMuted }]}>{skill.id}</Text>
                    <Text style={[styles.caption, { color: colors.foreground }]}>{skill.description}</Text>
                    {skill.tags.length > 0 && <Text style={[styles.caption, { color: colors.foregroundMuted }]}>
                      {skill.tags.join(" · ")}
                    </Text>}
                  </View>
                  <View style={styles.actions}>
                    <Action colors={colors} label="Edit" accessibilityLabel={"Edit skill " + skill.id} disabled={Boolean(busy)}
                      onPress={() => openSkillEditor(index, skill)} />
                    <Action colors={colors} label="Remove" accessibilityLabel={"Remove skill " + skill.id} variant="danger"
                      disabled={Boolean(busy)} onPress={() => setDraft({
                        ...draft, skills: draft.skills.filter((_, position) => position !== index),
                      })} />
                  </View>
                </View>
              </View>
            ))}
          </Panel>
          <Modal title={skillEditor?.index === null ? "Add skill" : "Edit skill"} open={Boolean(skillEditor)}
            onOpenChange={(open) => { if (!open) setSkillEditor(undefined); }}>
            {skillEditor && <Modal.Content>
              <Field colors={colors} label="Skill ID" value={skillEditor.fields.id}
                onChangeText={(value) => editSkillField("id", value)} error={skillErrors.id} />
              <Field colors={colors} label="Skill name" value={skillEditor.fields.name}
                onChangeText={(value) => editSkillField("name", value)} error={skillErrors.name} />
              <Field colors={colors} label="Description" value={skillEditor.fields.description} multiline
                onChangeText={(value) => editSkillField("description", value)} error={skillErrors.description} />
              <Field colors={colors} label="Tags (optional)" value={skillEditor.fields.tags} placeholder="e.g. analysis, complexity"
                onChangeText={(value) => editSkillField("tags", value)} />
              <View style={styles.saveBar}>
                <Action colors={colors} label="Cancel" onPress={() => setSkillEditor(undefined)} />
                <Action colors={colors} label={skillEditor.index === null ? "Add to list" : "Apply edit"} variant="primary"
                  onPress={applySkillEdit} />
              </View>
            </Modal.Content>}
          </Modal>
          <View style={styles.saveBar}>
            {dirty && <Text style={[styles.caption, styles.grow, { color: colors.foregroundMuted }]}>Unsaved changes</Text>}
            {dirty && <Action colors={colors} label="Discard" disabled={Boolean(busy)}
              onPress={() => void perform("refresh", refresh)} />}
            <Action colors={colors} label={busy === "save" ? "Saving…" : "Save changes"} variant="primary"
              disabled={Boolean(busy) || !dirty || !port || invalidPort} onPress={() => void perform("save", async () => {
                update(await save({ settings: { ...draft, port: Number(port) }, revision: runtime.revision, tlsChange }));
                toast.show("Settings saved", { variant: "success" });
              })} />
          </View>
          <Panel colors={colors} title="Device tokens" icon="KeyRound">
            <View style={[styles.createRow, wide && { flexDirection: "row", alignItems: "flex-end" }]}>
              <View style={wide && styles.grow}>
                <Field colors={colors} label="Device name" value={deviceName} placeholder="e.g. work-laptop"
                  disabled={Boolean(busy)} onChangeText={setDeviceName} />
              </View>
              <View style={{ alignSelf: wide ? "flex-end" : "flex-start" }}>
                <Action colors={colors} label="Generate token" icon="Plus" disabled={Boolean(busy) || !deviceName.trim()}
                  onPress={() => void perform("token", () => create(deviceName.trim(), false))} />
              </View>
            </View>
            {token && <View style={[styles.tokenReveal, { backgroundColor: colors.surface1, borderColor: colors.border }]}>
              <Text style={[styles.label, { color: colors.foreground }]}>Token for {token.name}</Text>
              <Text style={[styles.caption, { color: colors.foregroundMuted }]}>Copy it now. It is shown only once.</Text>
              <Text selectable style={[styles.url, { color: colors.foreground }]}>{token.value}</Text>
              <View style={styles.actions}>
                <Action colors={colors} label="Copy token" icon="Copy" onPress={() => void copy(token.value, "Token")} />
                <Action colors={colors} label="Hide token" onPress={() => setToken(undefined)} />
              </View>
            </View>}
            {devices.length === 0 && <Text style={[styles.caption, { color: colors.foregroundMuted }]}>No device tokens yet.</Text>}
            {devices.map(({ name, createdAt }) => (
              <View key={name} style={[styles.device, { borderColor: colors.border }]}>
                <View style={styles.line}>
                  <View style={[styles.deviceInfo, styles.grow]}>
                    <View style={[styles.deviceIcon, { backgroundColor: colors.surface1 }]}>
                      <Icon name="Laptop" size={17} color={colors.foregroundMuted} />
                    </View>
                    <View style={styles.grow}>
                      <Text style={[styles.label, { color: colors.foreground }]}>{name}</Text>
                      <Text style={[styles.caption, { color: colors.foregroundMuted }]}>
                        Created {new Date(createdAt).toLocaleDateString()}
                      </Text>
                    </View>
                  </View>
                  {pending?.name !== name && <View style={styles.actions}>
                    <Action colors={colors} label="Rotate" disabled={Boolean(busy)} onPress={() => setPending({ name, action: "rotate" })} />
                    <Action colors={colors} label="Revoke" variant="danger" disabled={Boolean(busy)} onPress={() => setPending({ name, action: "revoke" })} />
                  </View>}
                </View>
                {pending?.name === name && <View style={[styles.notice, { backgroundColor: colors.surface1, borderColor: colors.border }]}>
                  <Text style={[styles.grow, { color: colors.foreground }]}>The existing token will stop working.</Text>
                  <View style={styles.actions}>
                    <Action colors={colors} label="Cancel" disabled={Boolean(busy)} onPress={() => setPending(undefined)} />
                    <Action colors={colors} label={pending.action === "rotate" ? "Confirm rotation" : "Confirm revocation"}
                      variant={pending.action === "revoke" ? "danger" : "primary"} disabled={Boolean(busy)}
                      onPress={() => void perform("token", async () => {
                        if (pending.action === "rotate") await create(name, true);
                        else {
                          await revoke({ name });
                          if (token?.name === name) setToken(undefined);
                          setPending(undefined);
                          setDevices(await list({}));
                        }
                      })} />
                  </View>
                </View>}
              </View>
            ))}
          </Panel>
        </>}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { width: "100%", maxWidth: 920, alignSelf: "center", gap: 16 },
  statusPanel: { borderWidth: 1, borderRadius: 14, padding: 16, gap: 12 },
  statusHeader: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 9 },
  status: { flexDirection: "row", alignItems: "center", gap: 6, borderWidth: 1, borderRadius: 20, paddingHorizontal: 8, paddingVertical: 3 },
  dot: { width: 7, height: 7, borderRadius: 4 },
  endpoint: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 12, borderWidth: 1, borderRadius: 10, padding: 12 },
  url: { fontSize: 13, lineHeight: 19, marginTop: 3 },
  line: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 10 },
  actions: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 },
  button: { flexDirection: "row", alignItems: "center", alignSelf: "flex-start", justifyContent: "center", gap: 6, borderWidth: 1, borderRadius: 8, paddingHorizontal: 12, minHeight: 36 },
  actionText: { fontSize: 13, lineHeight: 18, fontWeight: "600" },
  grow: { flexGrow: 1, flexShrink: 1, minWidth: 0 },
  settingsGrid: { gap: 14 },
  panel: { flex: 1, minWidth: 0, borderWidth: 1, borderRadius: 14, padding: 16, gap: 12 },
  panelHeader: { flexDirection: "row", alignItems: "center", gap: 9 },
  heading: { fontSize: 17, lineHeight: 23, fontWeight: "700" },
  label: { fontSize: 13, lineHeight: 18, fontWeight: "600" },
  caption: { fontSize: 12, lineHeight: 17 },
  field: { minWidth: 0, gap: 6 },
  input: { minHeight: 40, borderRadius: 8, borderWidth: 1, paddingHorizontal: 11, paddingVertical: 8, fontSize: 14, lineHeight: 20 },
  textArea: { minHeight: 76, textAlignVertical: "top" },
  skillInfo: { gap: 3 },
  selects: { borderWidth: 1, borderRadius: 9, paddingHorizontal: 2 },
  saveBar: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "flex-end", gap: 8 },
  createRow: { gap: 10 },
  tokenReveal: { borderWidth: 1, borderRadius: 10, padding: 12, gap: 5 },
  device: { gap: 9, borderTopWidth: 1, paddingTop: 12 },
  deviceInfo: { flexDirection: "row", alignItems: "center", gap: 10 },
  deviceIcon: { width: 36, height: 36, borderRadius: 9, alignItems: "center", justifyContent: "center" },
  notice: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 9, borderWidth: 1, borderRadius: 10, padding: 10 },
});

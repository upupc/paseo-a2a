import { useEffect, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { copyText, Icon, ScrollView, SettingsSelect, SettingsSwitch, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { getProviderOptions, getState, issueToken, listTokens, revokeToken, saveSettings } from "../shared/contracts";

type Colors = PluginSurfaceProps["theme"]["colors"];
type RuntimeState = Awaited<ReturnType<ReturnType<typeof useStateRpc>>>;
type Device = { name: string; createdAt: string };
type ProviderOptions = { models: Choice[]; modes: Choice[] };
type Choice = { id: string; label: string };
type DeviceAction = { name: string; action: "rotate" | "revoke" };
type Operation = "refresh" | "save" | "provider" | "token";

function useStateRpc() { return useRpc(getState); }

function choices(selected: string, options: Choice[]) {
  const values = options.map(({ id, label }) => ({ value: id, label }));
  return values.some(({ value }) => value === selected) ? values : [{ value: selected, label: selected }, ...values];
}

function Action({ colors, label, icon, variant = "secondary", disabled, onPress }: {
  colors: Colors;
  label: string;
  icon?: string;
  variant?: "primary" | "secondary" | "danger";
  disabled?: boolean;
  onPress: () => void;
}) {
  const foreground = variant === "primary" ? colors.accentForeground
    : variant === "danger" ? colors.statusDanger : colors.foreground;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={disabled}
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

function Field({ colors, label, value, onChangeText, placeholder, disabled, error, numeric }: {
  colors: Colors; label: string; value: string; onChangeText: (value: string) => void;
  placeholder?: string; disabled?: boolean; error?: string; numeric?: boolean;
}) {
  const [focused, setFocused] = useState(false);
  return (
    <View style={styles.field}>
      <Text style={[styles.label, { color: colors.foreground }]}>{label}</Text>
      <TextInput accessibilityLabel={label} value={value} onChangeText={onChangeText} editable={!disabled}
        placeholder={placeholder} placeholderTextColor={colors.foregroundMuted} autoCapitalize="none"
        autoCorrect={false} keyboardType={numeric ? "number-pad" : "default"}
        onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
        style={[styles.input, { color: colors.foreground, backgroundColor: colors.surface0,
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
  const loadProvider = useRpc(getProviderOptions);
  const list = useRpc(listTokens);
  const issue = useRpc(issueToken);
  const revoke = useRpc(revokeToken);
  const [runtime, setRuntime] = useState<RuntimeState>();
  const [devices, setDevices] = useState<Device[]>([]);
  const [draft, setDraft] = useState<RuntimeState["settings"]>();
  const [options, setOptions] = useState<ProviderOptions>({ models: [], modes: [] });
  const [port, setPort] = useState("");
  const [deviceName, setDeviceName] = useState("");
  const [token, setToken] = useState<{ name: string; value: string }>();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState<Operation | null>("refresh");
  const [pending, setPending] = useState<DeviceAction>();
  const [width, setWidth] = useState(0);
  const wide = !layout.compact && width >= 740;
  const dirty = Boolean(runtime && draft &&
    (JSON.stringify(draft) !== JSON.stringify(runtime.settings) || port !== String(runtime.settings.port)));
  const invalidPort = port.length > 0 && (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535);

  function update(state: RuntimeState) {
    setRuntime(state);
    setDraft(state.settings);
    setPort(String(state.settings.port));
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
              <Field colors={colors} label="Port" value={port} onChangeText={setPort} numeric disabled={Boolean(busy)}
                error={invalidPort ? "Enter a port from 1 to 65535." : undefined} />
              <Field colors={colors} label="Client access URL" value={draft.publicUrl} placeholder="http://host:port"
                onChangeText={(publicUrl) => setDraft({ ...draft, publicUrl })} disabled={Boolean(busy)} />
            </Panel>
            <Panel colors={colors} title="Agent defaults" icon="Bot">
              <Field colors={colors} label="Workspace directory" value={draft.workspace} disabled={Boolean(busy)}
                onChangeText={(workspace) => setDraft({ ...draft, workspace })} />
              <View style={[styles.selects, { backgroundColor: colors.surface1, borderColor: colors.border }]}>
                <SettingsSelect label="Provider" value={draft.provider} options={choices(draft.provider, runtime.providers)}
                  disabled={Boolean(busy)} onValueChange={(provider) => void perform("provider", async () => {
                    const result = await loadProvider({ provider });
                    if (!result.defaultModel || !result.defaultMode) throw new Error("This provider has no selectable model or permission mode.");
                    setOptions(result);
                    setDraft({ ...draft, provider, model: result.defaultModel, mode: result.defaultMode });
                  })} />
                <SettingsSelect label="Model" value={draft.model} options={choices(draft.model, options.models)}
                  disabled={Boolean(busy)} onValueChange={(model) => setDraft({ ...draft, model })} />
                <SettingsSelect label="Permissions" value={draft.mode} options={choices(draft.mode, options.modes)}
                  disabled={Boolean(busy)} onValueChange={(mode) => setDraft({ ...draft, mode })} />
              </View>
            </Panel>
          </View>
          <View style={styles.saveBar}>
            {dirty && <Text style={[styles.caption, styles.grow, { color: colors.foregroundMuted }]}>Unsaved changes</Text>}
            {dirty && <Action colors={colors} label="Discard" disabled={Boolean(busy)}
              onPress={() => void perform("refresh", refresh)} />}
            <Action colors={colors} label={busy === "save" ? "Saving…" : "Save changes"} variant="primary"
              disabled={Boolean(busy) || !dirty || !port || invalidPort} onPress={() => void perform("save", async () => {
                update(await save({ settings: { ...draft, port: Number(port) }, revision: runtime.revision }));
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
  selects: { borderWidth: 1, borderRadius: 9, paddingHorizontal: 2 },
  saveBar: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "flex-end", gap: 8 },
  createRow: { gap: 10 },
  tokenReveal: { borderWidth: 1, borderRadius: 10, padding: 12, gap: 5 },
  device: { gap: 9, borderTopWidth: 1, paddingTop: 12 },
  deviceInfo: { flexDirection: "row", alignItems: "center", gap: 10 },
  deviceIcon: { width: 36, height: 36, borderRadius: 9, alignItems: "center", justifyContent: "center" },
  notice: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 9, borderWidth: 1, borderRadius: 10, padding: 10 },
});

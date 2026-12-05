import { useEffect, useState } from "react";
import { Button, Switch, Text, View } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import { copyText, ScrollView, SettingsInput, SettingsSection, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { getProviderOptions, getState, issueToken, listTokens, revokeToken, saveSettings } from "../shared/contracts";

type RuntimeState = Awaited<ReturnType<ReturnType<typeof useStateRpc>>>;
function useStateRpc() { return useRpc(getState); }

type ProviderOptions = { models: { id: string; label: string }[]; modes: { id: string; label: string }[] };

function choices(selected: string, options: { id: string; label: string }[]) {
  const values = options.map(({ id, label }) => ({ value: id, label }));
  return values.some(({ value }) => value === selected) ? values : [{ value: selected, label: selected }, ...values];
}

export function Configuration() {
  const load = useStateRpc();
  const save = useRpc(saveSettings);
  const loadProvider = useRpc(getProviderOptions);
  const list = useRpc(listTokens);
  const issue = useRpc(issueToken);
  const revoke = useRpc(revokeToken);
  const [runtime, setRuntime] = useState<RuntimeState>();
  const [devices, setDevices] = useState<{ name: string; createdAt: string }[]>([]);
  const [draft, setDraft] = useState<RuntimeState["settings"]>();
  const [options, setOptions] = useState<ProviderOptions>({ models: [], modes: [] });
  const [port, setPort] = useState("");
  const [deviceName, setDeviceName] = useState("");
  const [token, setToken] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<{ name: string; action: "rotate" | "revoke" }>();

  function update(state: RuntimeState) {
    setRuntime(state);
    setDraft(state.settings);
    setPort(String(state.settings.port));
  }
  async function perform(action: () => Promise<void>) {
    setBusy(true);
    setMessage("");
    try { await action(); }
    catch (error) { setMessage(error instanceof Error ? error.message : "Operation failed."); }
    finally { setBusy(false); }
  }
  async function refresh() {
    const [state, entries] = await Promise.all([load({}), list({})]);
    update(state);
    setDevices(entries);
    setOptions(await loadProvider({ provider: state.settings.provider }));
  }
  useEffect(() => { void perform(refresh); }, [load, list, loadProvider]);

  async function create(name: string, rotate: boolean) {
    setToken("");
    const result = await issue({ name, rotate });
    setToken(result.token);
    setDevices(await list({}));
  }

  return (
    <ScrollView contentContainerStyle={{ padding: 16, gap: 16 }}>
      {message ? <Text accessibilityRole="alert">{message}</Text> : null}
      <Button title="Refresh" disabled={busy} onPress={() => void perform(refresh)} />
      {runtime && draft ? <>
        <SettingsSection title="A2A listener">
          <Text>{runtime.listening ? runtime.cardUrl : runtime.error ?? "Stopped"}</Text>
          <Switch accessibilityLabel="Enable A2A listener" value={draft.enabled} disabled={busy}
            onValueChange={(enabled) => setDraft({ ...draft, enabled })} />
          <SettingsInput key={"port-" + runtime.revision} label="Port" initialValue={port} onChangeText={setPort} />
          <SettingsInput key={"url-" + runtime.revision} label="Client access URL" initialValue={draft.publicUrl}
            onChangeText={(publicUrl) => setDraft({ ...draft, publicUrl })} />
        </SettingsSection>
        <SettingsSection title="Agent defaults">
          <SettingsInput key={"workspace-" + runtime.revision} label="Workspace directory" initialValue={draft.workspace}
            onChangeText={(workspace) => setDraft({ ...draft, workspace })} />
          <SettingsSelect label="Provider" value={draft.provider} options={choices(draft.provider, runtime.providers)}
            onValueChange={(provider) => void perform(async () => {
              const result = await loadProvider({ provider });
              if (!result.defaultModel || !result.defaultMode) throw new Error("This provider has no selectable model or permission mode.");
              setOptions(result);
              setDraft({ ...draft, provider, model: result.defaultModel, mode: result.defaultMode });
            })} />
          <SettingsSelect label="Model" value={draft.model} options={choices(draft.model, options.models)}
            onValueChange={(model) => setDraft({ ...draft, model })} />
          <SettingsSelect label="Permissions" value={draft.mode} options={choices(draft.mode, options.modes)}
            onValueChange={(mode) => setDraft({ ...draft, mode })} />
          <Button title="Save settings" disabled={busy} onPress={() => void perform(async () => {
            update(await save({ settings: { ...draft, port: Number(port) }, revision: runtime.revision }));
          })} />
        </SettingsSection>
        <SettingsSection title="Device tokens">
          <SettingsInput label="Device name" initialValue={deviceName} onChangeText={setDeviceName} />
          <Button title="Generate token" disabled={busy || !deviceName.trim()}
            onPress={() => void perform(() => create(deviceName, false))} />
          {token ? <View>
            <Text selectable>{token}</Text>
            <Button title="Copy token" onPress={() => void perform(() => copyText(token))} />
            <Button title="Hide token" onPress={() => setToken("")} />
          </View> : null}
          {devices.map(({ name, createdAt }) => <View key={name}>
            <Text>{name} · {new Date(createdAt).toLocaleDateString()}</Text>
            {pending?.name === name ? <>
              <Button title={pending.action === "rotate" ? "Confirm rotation" : "Confirm revocation"}
                disabled={busy} onPress={() => void perform(async () => {
                  if (pending.action === "rotate") await create(name, true);
                  else { await revoke({ name }); setToken(""); setDevices(await list({})); }
                  setPending(undefined);
                })} />
              <Button title="Cancel" disabled={busy} onPress={() => setPending(undefined)} />
            </> : <>
              <Button title="Rotate" disabled={busy} onPress={() => setPending({ name, action: "rotate" })} />
              <Button title="Revoke" disabled={busy} onPress={() => setPending({ name, action: "revoke" })} />
            </>}
          </View>)}
        </SettingsSection>
      </> : null}
    </ScrollView>
  );
}

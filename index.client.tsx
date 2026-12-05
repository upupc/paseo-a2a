import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Configuration } from "./client/configuration";

export default function contribute(client: PluginClientContext) {
  return client.addSettingsScreen({
    id: "configuration", title: "Paseo A2A", icon: "Settings", Component: Configuration,
  });
}

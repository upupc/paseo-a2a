import type { PaseoProviderModesResult } from "@getpaseo/client";

export function defaultPermissionMode(result: PaseoProviderModesResult) {
  if (result.error) return null;
  const modes = result.modes ?? [];
  return modes.find(({ colorTier }) => colorTier === "safe")?.id
    ?? modes.find(({ colorTier }) => colorTier === "moderate")?.id
    ?? modes.find(({ colorTier }) => colorTier === "planning")?.id
    ?? null;
}

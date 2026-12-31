import type { ComponentType } from "react";
import { PluginChannelSection } from "../settings/RemoteBindDialogs.tsx";
import { GithubAppIdentitySection } from "./GithubAppIdentitySection.tsx";
import { GithubPreflightSection } from "./GithubPreflightSection.tsx";
import type { PluginListItem } from "./plugin-types.ts";

/**
 * Capability prefix plugins declare in `extensionPoints` to opt into a
 * custom settings section rendered on their detail page.
 */
export const PLUGIN_SETTINGS_SECTION_PREFIX = "settings.section:";

export interface PluginSettingsSectionProps {
  readonly plugin: PluginListItem;
}

export interface PluginSettingsSectionDescriptor {
  readonly id: string;
  /** Capability / extension-point key declared by a plugin to opt in. */
  readonly capability: string;
  readonly component: ComponentType<PluginSettingsSectionProps>;
}

function ChannelSettingsSection({ plugin }: PluginSettingsSectionProps) {
  return <PluginChannelSection pluginId={plugin.id} />;
}

const SETTINGS_SECTION_REGISTRY: readonly PluginSettingsSectionDescriptor[] = [
  {
    id: "channel",
    capability: "channel",
    component: ChannelSettingsSection,
  },
  {
    id: "github-app-identity",
    capability: `${PLUGIN_SETTINGS_SECTION_PREFIX}github-app-identity`,
    component: GithubAppIdentitySection,
  },
  {
    id: "github-preflight",
    capability: `${PLUGIN_SETTINGS_SECTION_PREFIX}github-preflight`,
    component: GithubPreflightSection,
  },
];

/**
 * Resolve custom settings sections for a plugin based strictly on its declared
 * capabilities (`extensionPoints`), never by branching on a plugin ID.
 */
export function resolvePluginSettingsSections(
  plugin: Pick<PluginListItem, "extensionPoints">,
): readonly PluginSettingsSectionDescriptor[] {
  const eps = plugin.extensionPoints;
  if (!eps || eps.length === 0) return [];
  const capabilities = new Set(eps);
  return SETTINGS_SECTION_REGISTRY.filter((entry) =>
    capabilities.has(entry.capability),
  );
}

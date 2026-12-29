import type { LayeredConfigService } from "./layered-config-service.ts";
import type { ConfigLayer } from "./config-schema.ts";

export const KEYBINDING_ACTIONS = [
  "agentHub",
  "sessionSwitcher",
  "historySearch",
  "cycleEffort",
  "cyclePermission",
] as const;

export type KeybindingAction = (typeof KEYBINDING_ACTIONS)[number];

export interface KeybindingDescriptor {
  readonly action: KeybindingAction;
  readonly defaultBinding: string;
  readonly description: string;
}

export interface ResolvedKeybinding extends KeybindingDescriptor {
  readonly binding: string;
  readonly source: ConfigLayer;
  readonly customized: boolean;
}

export const BUILTIN_KEYBINDINGS: readonly KeybindingDescriptor[] = [
  {
    action: "agentHub",
    defaultBinding: "Alt+A",
    description: "Toggle Agent Hub drawer",
  },
  {
    action: "sessionSwitcher",
    defaultBinding: "Mod+P",
    description: "Open quick session switcher",
  },
  {
    action: "historySearch",
    defaultBinding: "Mod+Shift+H",
    description: "Search prompt input history",
  },
  {
    action: "cycleEffort",
    defaultBinding: "Shift+Tab",
    description: "Cycle reasoning effort level",
  },
  {
    action: "cyclePermission",
    defaultBinding: "Mod+Shift+P",
    description: "Cycle the permission mode (never enters turbo)",
  },
];

export function isValidKeybindingAction(
  action: string,
): action is KeybindingAction {
  return (KEYBINDING_ACTIONS as readonly string[]).includes(action);
}

export class KeybindingRegistry {
  private readonly configService: LayeredConfigService;

  constructor(configService: LayeredConfigService) {
    this.configService = configService;
  }

  list(cwd?: string): ResolvedKeybinding[] {
    return BUILTIN_KEYBINDINGS.map((desc) => {
      const explained = this.configService.explain(`keybindings.${desc.action}`, {
        cwd,
      });
      const binding =
        typeof explained.value === "string" && explained.value.trim().length > 0
          ? explained.value.trim()
          : desc.defaultBinding;
      return {
        ...desc,
        binding,
        source: explained.source,
        customized: binding !== desc.defaultBinding,
      };
    });
  }

  get(action: string, cwd?: string): ResolvedKeybinding {
    if (!isValidKeybindingAction(action)) {
      throw new Error(
        `Unknown keybinding action "${action}". Valid actions: ${KEYBINDING_ACTIONS.join(", ")}`,
      );
    }
    return this.list(cwd).find((item) => item.action === action)!;
  }

  set(action: string, binding: string): ResolvedKeybinding {
    if (!isValidKeybindingAction(action)) {
      throw new Error(
        `Unknown keybinding action "${action}". Valid actions: ${KEYBINDING_ACTIONS.join(", ")}`,
      );
    }
    const trimmed = binding.trim();
    if (!trimmed) {
      throw new Error("Keybinding cannot be empty");
    }
    this.configService.set(`keybindings.${action}`, trimmed, {
      scope: "global",
    });
    return this.get(action);
  }

  reset(action: string): ResolvedKeybinding {
    if (!isValidKeybindingAction(action)) {
      throw new Error(
        `Unknown keybinding action "${action}". Valid actions: ${KEYBINDING_ACTIONS.join(", ")}`,
      );
    }
    this.configService.unset(`keybindings.${action}`, { scope: "global" });
    return this.get(action);
  }
}

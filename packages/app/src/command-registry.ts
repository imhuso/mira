import type { Kernel } from "@mira/kernel";
import {
  COMMAND_CONTRIBUTION_POINT,
  type CommandDefinition,
  type CommandMetadata,
  type CommandRegistry,
} from "@mira/ui-api";

function toMetadata(def: CommandDefinition): CommandMetadata {
  return {
    id: def.id,
    domain: def.domain,
    action: def.action,
    ...(def.aliases ? { aliases: def.aliases } : {}),
    description: def.description,
    ...(def.kind ? { kind: def.kind } : {}),
    ...(def.positionalArgs ? { positionalArgs: def.positionalArgs } : {}),
    ...(def.cwdFromShell ? { cwdFromShell: def.cwdFromShell } : {}),
    inputSchema: def.inputSchema,
    ...(def.outputSchema ? { outputSchema: def.outputSchema } : {}),
    ...(def.automationAction ? { automationAction: true } : {}),
    ...(def.safeguardOverrides ? { safeguardOverrides: def.safeguardOverrides } : {}),
    ...(def.destructive ? { destructive: true } : {}),
  };
}

function isCommandDefinition(item: unknown): item is CommandDefinition {
  if (typeof item !== "object" || item === null) {
    return false;
  }
  const candidate = item as Partial<CommandDefinition>;
  return (
    typeof candidate.id === "string" &&
    candidate.id.length > 0 &&
    typeof candidate.domain === "string" &&
    typeof candidate.action === "string" &&
    typeof candidate.description === "string" &&
    typeof candidate.handler === "function" &&
    typeof candidate.inputSchema === "object" &&
    candidate.inputSchema !== null
  );
}

/**
 * Unified command registry combining Core built-in commands with plugin
 * contributions registered under the `"command"` extension point.
 */
export class CoreCommandRegistry implements CommandRegistry {
  private readonly builtins = new Map<string, CommandDefinition>();
  private readonly kernel: Kernel;

  constructor(kernel: Kernel) {
    this.kernel = kernel;
  }

  register<TInput = Record<string, unknown>, TOutput = unknown>(
    def: CommandDefinition<TInput, TOutput>,
  ): void {
    if (this.builtins.has(def.id)) {
      throw new Error(`Command "${def.id}" is already registered`);
    }
    this.builtins.set(def.id, def as CommandDefinition);
  }

  private getAllDefinitions(): Map<string, CommandDefinition> {
    const map = new Map<string, CommandDefinition>(this.builtins);
    const contributed = this.kernel.contributions.getAll<unknown>(
      COMMAND_CONTRIBUTION_POINT,
    );
    for (const item of contributed) {
      if (isCommandDefinition(item) && !map.has(item.id)) {
        map.set(item.id, item);
      }
    }
    return map;
  }

  get(id: string): CommandDefinition | undefined {
    const builtin = this.builtins.get(id);
    if (builtin) {
      return builtin;
    }
    return this.getAllDefinitions().get(id);
  }

  has(id: string): boolean {
    return this.get(id) !== undefined;
  }

  /**
   * Plugin id that contributed a command (`core` for built-ins), or undefined when unknown.
   */
  ownerOf(id: string): string | undefined {
    if (this.builtins.has(id)) {
      return "core";
    }
    const entries = this.kernel.contributions.getEntries<unknown>(
      COMMAND_CONTRIBUTION_POINT,
    );
    for (const entry of entries) {
      if (isCommandDefinition(entry.item) && entry.item.id === id) {
        return entry.owner;
      }
    }
    return undefined;
  }

  list(): readonly CommandMetadata[] {
    return [...this.getAllDefinitions().values()]
      .map(toMetadata)
      .sort((a, b) => a.id.localeCompare(b.id));
  }
}

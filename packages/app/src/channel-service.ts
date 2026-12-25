import type { Kernel, Unsubscribe } from "@mira/kernel";
import type { Store } from "@mira/store-api";
import {
  CHANNEL_CONTRIBUTION_POINT,
  CHANNEL_MESSAGE_INBOUND_TOPIC,
  CHANNEL_MESSAGE_OUTBOUND_TOPIC,
  CHANNEL_UPDATED_TOPIC,
  type ChannelActionCard,
  type ChannelEditCardOptions,
  type ChannelInboundMessage,
  type ChannelLaneOptions,
  type ChannelMessageRecord,
  type ChannelOutboundMessage,
  type ChannelProvider,
  type ChannelSendResult,
  type ChannelSummary,
  type ChannelTarget,
} from "@mira/ui-api";
import { AppError } from "./errors.ts";

const CHANNEL_HISTORY_KV_KEY = "channel:messages:recent";
const MAX_CHANNEL_HISTORY = 200;

function isChannelProvider(item: unknown): item is ChannelProvider {
  if (!item || typeof item !== "object") return false;
  const candidate = item as Partial<ChannelProvider>;
  return (
    typeof candidate.id === "string" &&
    candidate.id.trim().length > 0 &&
    typeof candidate.name === "string" &&
    typeof candidate.status === "function" &&
    typeof candidate.send === "function"
  );
}

/**
 * L4 messaging channel coordinator aggregating plugin-contributed `channel`
 * providers (e.g. Telegram, Slack, Feishu) for outbound notifications and
 * inbound message routing.
 */
export class ChannelService {
  private readonly kernel: Kernel;
  private messages: ChannelMessageRecord[] = [];
  private hydrated = false;

  constructor(kernel: Kernel) {
    this.kernel = kernel;
  }

  async hydrateFromStore(): Promise<void> {
    if (this.hydrated) return;
    this.hydrated = true;
    const store = this.kernel.services.tryGet<Store>("store");
    if (!store) return;
    try {
      const saved = await store.kv.get<ChannelMessageRecord[]>(
        CHANNEL_HISTORY_KV_KEY,
      );
      if (Array.isArray(saved) && saved.length > 0) {
        this.messages = saved.slice(-MAX_CHANNEL_HISTORY);
      }
    } catch {
      // Ignore corrupt persisted history
    }
  }

  private async persistHistory(): Promise<void> {
    const store = this.kernel.services.tryGet<Store>("store");
    if (!store) return;
    try {
      await store.kv.set(
        CHANNEL_HISTORY_KV_KEY,
        this.messages.slice(-MAX_CHANNEL_HISTORY),
      );
    } catch {
      // Best-effort persistence
    }
  }

  private recordMessage(record: ChannelMessageRecord): void {
    this.messages.push(record);
    if (this.messages.length > MAX_CHANNEL_HISTORY) {
      this.messages = this.messages.slice(-MAX_CHANNEL_HISTORY);
    }
    void this.persistHistory();
  }

  /**
   * Clears one conversation (e.g. remote `/clear`): asks the provider to delete the chat
   * as far as the platform allows, then drops Mira's recorded history for the channel.
   */
  async clearConversation(
    channelId: string,
    target: string,
  ): Promise<{ readonly ok: boolean; readonly error?: string }> {
    const provider = this.getProvider(channelId);
    const result = provider?.clearChat
      ? await provider.clearChat(target)
      : { ok: true };
    this.messages = this.messages.filter((m) => m.channelId !== channelId);
    void this.persistHistory();
    this.notifyUpdated(channelId);
    return result;
  }

  getProviderEntries(): readonly {
    readonly pluginId: string;
    readonly provider: ChannelProvider;
  }[] {
    const entries = this.kernel.contributions.getEntries<unknown>(
      CHANNEL_CONTRIBUTION_POINT,
    );
    const seen = new Map<
      string,
      { readonly pluginId: string; readonly provider: ChannelProvider }
    >();
    for (const entry of entries) {
      if (isChannelProvider(entry.item) && !seen.has(entry.item.id)) {
        seen.set(entry.item.id, {
          pluginId: entry.owner,
          provider: entry.item,
        });
      }
    }
    return [...seen.values()].sort((a, b) =>
      a.provider.id.localeCompare(b.provider.id),
    );
  }

  getProviders(): readonly ChannelProvider[] {
    return this.getProviderEntries().map((e) => e.provider);
  }

  getProvider(channelId: string): ChannelProvider | undefined {
    return this.getProviders().find((p) => p.id === channelId);
  }

  list(): readonly ChannelSummary[] {
    return this.getProviders().map((provider) => {
      let status: ChannelSummary["status"];
      try {
        status = provider.status();
      } catch (err) {
        status = {
          state: "error",
          error: err instanceof Error ? err.message : String(err),
          updatedAt: Date.now(),
        };
      }
      return {
        id: provider.id,
        name: provider.name,
        ...(provider.description !== undefined
          ? { description: provider.description }
          : {}),
        ...(provider.icon !== undefined ? { icon: provider.icon } : {}),
        status,
        ...(provider.caps !== undefined ? { caps: provider.caps } : {}),
        ...(provider.qrLogin !== undefined ? { supportsQrLogin: true } : {}),
        ...(provider.onInbound !== undefined ? { bidirectional: true } : {}),
      };
    });
  }

  async listTargets(channelId: string): Promise<readonly ChannelTarget[]> {
    const provider = this.getProvider(channelId);
    if (!provider) {
      throw new AppError(
        "CHANNEL_NOT_FOUND",
        -32004,
        `Channel "${channelId}" not found`,
        { channelId },
      );
    }
    if (!provider.listTargets) {
      return [];
    }
    return provider.listTargets();
  }

  async send(
    channelId: string,
    message: ChannelOutboundMessage,
  ): Promise<ChannelSendResult> {
    const provider = this.getProvider(channelId);
    if (!provider) {
      throw new AppError(
        "CHANNEL_NOT_FOUND",
        -32004,
        `Channel "${channelId}" not found`,
        { channelId },
      );
    }
    const result = await provider.send(message);
    if (result.ok) {
      const record: ChannelMessageRecord = {
        id: result.messageId ?? `out_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        channelId,
        direction: "outbound",
        target: result.target ?? message.target ?? "default",
        text: message.text,
        timestamp: Date.now(),
        ...(message.metadata ? { metadata: message.metadata } : {}),
      };
      this.recordMessage(record);
      this.kernel.events.emit(CHANNEL_MESSAGE_OUTBOUND_TOPIC, record);
    }
    return result;
  }

  async sendCard(
    channelId: string,
    target: string,
    card: ChannelActionCard,
    options?: ChannelLaneOptions,
  ): Promise<ChannelSendResult> {
    const provider = this.getProvider(channelId);
    if (!provider) {
      throw new AppError(
        "CHANNEL_NOT_FOUND",
        -32004,
        `Channel "${channelId}" not found`,
        { channelId },
      );
    }
    if (!provider.sendCard) {
      return {
        ok: false,
        target,
        error: `Channel "${channelId}" does not implement sendCard`,
      };
    }
    const result = await provider.sendCard(target, card, options);
    if (result.ok) {
      const record: ChannelMessageRecord = {
        id:
          result.messageId ??
          `card_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        channelId,
        direction: "outbound",
        target: result.target ?? target,
        text: `[卡片] ${card.title}`,
        timestamp: Date.now(),
        metadata: { cardId: card.id },
      };
      this.recordMessage(record);
      this.kernel.events.emit(CHANNEL_MESSAGE_OUTBOUND_TOPIC, record);
    }
    return result;
  }

  async editCard(
    channelId: string,
    target: string,
    messageRef: string,
    updatedText: string,
    options?: ChannelEditCardOptions,
  ): Promise<{ readonly ok: boolean; readonly error?: string }> {
    const provider = this.getProvider(channelId);
    if (!provider?.editCard) {
      return { ok: false, error: "editCard unsupported" };
    }
    return provider.editCard(target, messageRef, updatedText, options);
  }

  async sendTyping(
    channelId: string,
    target: string,
    options?: ChannelLaneOptions,
  ): Promise<void> {
    const provider = this.getProvider(channelId);
    if (!provider?.sendTyping) return;
    await provider.sendTyping(target, options);
  }

  emitInbound(message: ChannelInboundMessage): ChannelMessageRecord {
    const record: ChannelMessageRecord = {
      id: message.id,
      channelId: message.channelId,
      direction: "inbound",
      target: message.target,
      ...(message.senderName ? { senderName: message.senderName } : {}),
      text: message.text,
      timestamp: message.timestamp,
      ...(message.metadata ? { metadata: message.metadata } : {}),
    };
    this.recordMessage(record);
    this.kernel.events.emit(CHANNEL_MESSAGE_INBOUND_TOPIC, message);
    return record;
  }

  onInbound(handler: (message: ChannelInboundMessage) => void): Unsubscribe {
    return this.kernel.events.on<ChannelInboundMessage>(
      CHANNEL_MESSAGE_INBOUND_TOPIC,
      handler,
    );
  }

  notifyUpdated(channelId?: string): void {
    this.kernel.events.emit(CHANNEL_UPDATED_TOPIC, {
      ...(channelId ? { channelId } : {}),
      channels: this.list(),
      updatedAt: Date.now(),
    });
  }

  listMessages(options?: {
    readonly channelId?: string;
    readonly limit?: number;
  }): readonly ChannelMessageRecord[] {
    let items = this.messages;
    if (options?.channelId) {
      items = items.filter((m) => m.channelId === options.channelId);
    }
    const limit = Math.max(1, Math.min(options?.limit ?? 50, MAX_CHANNEL_HISTORY));
    return items.slice(-limit);
  }
}

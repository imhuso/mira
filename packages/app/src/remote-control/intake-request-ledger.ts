import { randomUUID } from "node:crypto";
import { CHANNEL_LANES, type ChannelLane } from "@mira/ui-api";

const MAX_SEEN_MESSAGES = 1_000;
const MAX_LOADED_REQUESTS = 500;

/** One accepted external message that has no final reply yet. Never holds its text. */
export interface IntakeRequestRecord {
  readonly id: string;
  readonly channelId: string;
  readonly peerId: string;
  readonly lane: ChannelLane;
  readonly messageId?: string;
  /** The bot message that currently tells the submitter to wait. */
  readonly placeholderId?: string;
}

function parseRecord(raw: unknown): IntakeRequestRecord | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const { id, channelId, peerId, lane, messageId, placeholderId } = raw as Record<string, unknown>;
  if (typeof id !== "string" || typeof channelId !== "string" || typeof peerId !== "string") {
    return undefined;
  }
  return {
    id,
    channelId,
    peerId,
    lane: CHANNEL_LANES.find((known) => known === lane) ?? "secretary",
    ...(typeof messageId === "string" ? { messageId } : {}),
    ...(typeof placeholderId === "string" ? { placeholderId } : {}),
  };
}

/**
 * Which external messages were already accepted, and which of them are unfinished. Both live in
 * one stored value, so a crash cannot leave a message accepted without a record to close.
 */
export class IntakeRequestLedger {
  private readonly save: (value: unknown) => Promise<void>;
  private readonly seen = new Set<string>();
  private readonly open = new Map<string, IntakeRequestRecord>();
  private readonly interruptedIds = new Set<string>();
  private lastWrite: Promise<void> = Promise.resolve();
  private queuedWrite: Promise<void> | undefined;

  constructor(save: (value: unknown) => Promise<void>) {
    this.save = save;
  }

  /** Takes over what an earlier process left behind; its unfinished requests are interrupted. */
  load(raw: unknown): void {
    if (!raw || typeof raw !== "object") return;
    const { seen, open } = raw as { readonly seen?: unknown; readonly open?: unknown };
    if (Array.isArray(seen)) {
      for (const key of seen.slice(-MAX_SEEN_MESSAGES)) {
        if (typeof key === "string") this.seen.add(key);
      }
    }
    if (Array.isArray(open)) {
      for (const entry of open.slice(-MAX_LOADED_REQUESTS)) {
        const record = parseRecord(entry);
        if (!record) continue;
        this.open.set(record.id, record);
        this.interruptedIds.add(record.id);
      }
    }
  }

  /** Accepts a message and returns its record id, or `undefined` when it was accepted before. */
  claim(request: Omit<IntakeRequestRecord, "id" | "placeholderId">): string | undefined {
    if (request.messageId) {
      const key = JSON.stringify([request.channelId, request.peerId, request.messageId]);
      if (this.seen.has(key)) return undefined;
      this.seen.add(key);
      if (this.seen.size > MAX_SEEN_MESSAGES) {
        for (const oldest of this.seen) {
          this.seen.delete(oldest);
          break;
        }
      }
    }
    const id = randomUUID();
    this.open.set(id, { ...request, id });
    return id;
  }

  async setPlaceholder(id: string, placeholderId: string | undefined): Promise<void> {
    const record = this.open.get(id);
    if (!record || record.placeholderId === placeholderId) return;
    const { placeholderId: _previous, ...rest } = record;
    this.open.set(id, placeholderId ? { ...rest, placeholderId } : rest);
    await this.flush();
  }

  /** Resolves once the removal is stored; `false` when the record was already gone. */
  async close(id: string): Promise<boolean> {
    if (!this.open.delete(id)) return false;
    this.interruptedIds.delete(id);
    await this.flush();
    return true;
  }

  interrupted(): readonly IntakeRequestRecord[] {
    return [...this.open.values()].filter(({ id }) => this.interruptedIds.has(id));
  }

  /** Forgets the unfinished requests of a channel whose binding ended. */
  dropChannel(channelId: string): void {
    for (const record of this.open.values()) {
      if (record.channelId === channelId) void this.close(record.id);
    }
  }

  /** The new chat numbers its messages from scratch, so the old message ids are dropped. */
  migratePeer(channelId: string, fromPeerId: string, toPeerId: string): void {
    for (const { id, lane, ...record } of this.open.values()) {
      if (record.channelId !== channelId || record.peerId !== fromPeerId) continue;
      this.open.set(id, { id, channelId, peerId: toPeerId, lane });
    }
    void this.flush();
  }

  /** Resolves once the current state is stored. Failures are ignored: the state stays in memory. */
  flush(): Promise<void> {
    this.queuedWrite ??= this.lastWrite = this.lastWrite
      .then(() => {
        this.queuedWrite = undefined;
        return this.save({ seen: [...this.seen], open: [...this.open.values()] });
      })
      .catch(() => {});
    return this.queuedWrite;
  }
}

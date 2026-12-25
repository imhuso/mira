import type { Kernel } from "@mira/kernel";
import type { KvStore } from "@mira/store-api";
import type { TeamTimelineEvent } from "@mira/ui-api";

export const TEAM_EVENTS_KV_PREFIX = "team_events:";
export const MAX_TEAM_EVENTS = 500;
export const TEAM_TIMELINE_UPDATED_TOPIC = "team.timeline.updated";

const memoryRingBuffers = new Map<string, readonly TeamTimelineEvent[]>();

export function teamEventsKvKey(rootSessionId: string): string {
  return `${TEAM_EVENTS_KV_PREFIX}${rootSessionId}`;
}

export async function readTeamStoredEvents(
  kernel: Kernel | undefined,
  rootSessionId: string,
): Promise<readonly TeamTimelineEvent[]> {
  if (!rootSessionId) return [];
  const store = kernel?.services.tryGet<{ readonly kv: KvStore }>("store");
  if (store) {
    const raw = await store.kv.get<unknown>(teamEventsKvKey(rootSessionId));
    if (Array.isArray(raw)) {
      return raw.filter(
        (item): item is TeamTimelineEvent =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as TeamTimelineEvent).at === "number" &&
          typeof (item as TeamTimelineEvent).kind === "string" &&
          typeof (item as TeamTimelineEvent).from === "string" &&
          typeof (item as TeamTimelineEvent).summary === "string" &&
          typeof (item as TeamTimelineEvent).ref === "string",
      );
    }
  }
  return memoryRingBuffers.get(rootSessionId) ?? [];
}

export async function appendTeamStoredEvent(
  kernel: Kernel | undefined,
  rootSessionId: string,
  event: TeamTimelineEvent,
): Promise<readonly TeamTimelineEvent[]> {
  if (!rootSessionId) return [];
  const existing = await readTeamStoredEvents(kernel, rootSessionId);
  const combined = [...existing, event];
  const bounded =
    combined.length > MAX_TEAM_EVENTS
      ? combined.slice(combined.length - MAX_TEAM_EVENTS)
      : combined;
  memoryRingBuffers.set(rootSessionId, bounded);
  const store = kernel?.services.tryGet<{ readonly kv: KvStore }>("store");
  if (store) {
    await store.kv.set(teamEventsKvKey(rootSessionId), bounded);
  }
  kernel?.events.emit(TEAM_TIMELINE_UPDATED_TOPIC, {
    sessionId: rootSessionId,
    event,
  });
  return bounded;
}

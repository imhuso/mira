/**
 * Brief-based dispatch gates for `task` calls (`team.guard.planGate` /
 * `dynamicGate` / `surfaceGate`), compatible with the OMP lead-guard keys of
 * the same name:
 *
 * - `planGate`: briefs for the listed roles must carry `<marker><path…>` on one line.
 * - `dynamicGate`: briefs for the listed roles that hit a pattern (start services,
 *   run full-chain acceptance) must carry `<marker><trigger> <changed file>` on one line.
 * - `surfaceGate`: briefs for the listed roles that hit a UI path pattern must
 *   carry `<marker><reason>`, otherwise UI work has to go to a UI role.
 */

export interface DispatchGateSpec {
  readonly roles: ReadonlySet<string>;
  readonly marker: string;
  readonly hint?: string;
  readonly patterns: readonly RegExp[];
}

export type DispatchGateKind = "planGate" | "dynamicGate" | "surfaceGate";

export interface DispatchGateBlock {
  readonly gate: DispatchGateKind;
  readonly role: string;
  /** Pattern that triggered the gate (dynamic / surface gates). */
  readonly hit?: string;
  readonly marker: string;
  readonly hint?: string;
}

/** A file path or a file name with a known source/config extension. */
const CHANGED_PATH_RE =
  /[\w.-]+\/[\w./-]+|[\w-]+\.(?:java|kt|ts|tsx|vue|mjs|js|xml|ya?ml|sql|properties|rs|go|py|swift)\b/;

function parseRoles(raw: unknown): ReadonlySet<string> {
  const list = Array.isArray(raw)
    ? raw.filter((r): r is string => typeof r === "string")
    : typeof raw === "string"
      ? raw.split(",")
      : [];
  return new Set(list.map((r) => r.trim()).filter((r) => r.length > 0));
}

/** Normalizes one gate config; returns `undefined` when it is disabled or incomplete. */
export function parseDispatchGate(
  raw: unknown,
  requirePatterns: boolean,
): DispatchGateSpec | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.enabled === false) return undefined;
  const roles = parseRoles(obj.roles);
  const marker = typeof obj.marker === "string" ? obj.marker.trim() : "";
  if (roles.size === 0 || !marker) return undefined;
  const patterns: RegExp[] = [];
  if (Array.isArray(obj.patterns)) {
    for (const p of obj.patterns) {
      if (typeof p !== "string" || !p) continue;
      try {
        patterns.push(new RegExp(p));
      } catch {
        // Invalid pattern: skip it rather than disabling the whole gate.
      }
    }
  }
  if (requirePatterns && patterns.length === 0) return undefined;
  const hint = typeof obj.hint === "string" && obj.hint.trim() ? obj.hint.trim() : undefined;
  return { roles, marker, hint, patterns };
}

interface DispatchItem {
  readonly role: string;
  /** Shared context + the task brief. */
  readonly brief: string;
  /** Shared context + every string field of the item. */
  readonly allText: string;
}

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) collectStrings(v, out);
  else if (value && typeof value === "object") {
    for (const v of Object.values(value)) collectStrings(v, out);
  }
}

function nonEmptyRole(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Top-level fallback role from `task` args (`agent` takes precedence over `role`). */
export function topLevelDispatchRole(
  args: Readonly<Record<string, unknown>> | undefined,
): string | undefined {
  if (!args) return undefined;
  return nonEmptyRole(args.agent) ?? nonEmptyRole(args.role);
}

/**
 * Resolves the effective dispatch role for one `task` item, matching `parseTasksFromArgs`:
 * item `agent` -> item `role` -> top-level `agent` -> top-level `role` -> `undefined`.
 */
export function resolveDispatchRole(
  item: unknown,
  args: Readonly<Record<string, unknown>> | undefined,
): string | undefined {
  if (item && typeof item === "object" && !Array.isArray(item)) {
    const rec = item as Record<string, unknown>;
    const itemRole = nonEmptyRole(rec.agent) ?? nonEmptyRole(rec.role);
    if (itemRole) return itemRole;
  }
  return topLevelDispatchRole(args);
}

function dispatchItems(args: Readonly<Record<string, unknown>> | undefined): DispatchItem[] {
  if (!args) return [];
  const shared = typeof args.context === "string" ? args.context : "";
  const rawItems: unknown[] = Array.isArray(args.tasks) ? args.tasks : [args];
  const items: DispatchItem[] = [];
  for (const raw of rawItems) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const role = resolveDispatchRole(rec, args);
    if (!role) continue;
    const strings: string[] = [];
    collectStrings(rec, strings);
    const task = typeof rec.task === "string" ? rec.task : "";
    items.push({
      role,
      brief: `${shared}\n${task}`,
      allText: `${shared}\n${strings.join("\n")}`,
    });
  }
  return items;
}

/** Rest of the line after the first `marker` occurrence, or `undefined` when absent. */
function markerLine(text: string, marker: string): string | undefined {
  const at = text.indexOf(marker);
  if (at < 0) return undefined;
  return text.slice(at + marker.length).split("\n")[0] ?? "";
}

export interface DispatchGates {
  readonly planGate?: unknown;
  readonly dynamicGate?: unknown;
  readonly surfaceGate?: unknown;
}

/** Returns the first gate a `task` dispatch violates, or `undefined` when it passes. */
export function checkDispatchGates(
  gates: DispatchGates,
  args: Readonly<Record<string, unknown>> | undefined,
): DispatchGateBlock | undefined {
  const plan = parseDispatchGate(gates.planGate, false);
  const dynamic = parseDispatchGate(gates.dynamicGate, true);
  const surface = parseDispatchGate(gates.surfaceGate, true);
  if (!plan && !dynamic && !surface) return undefined;

  for (const item of dispatchItems(args)) {
    if (plan?.roles.has(item.role)) {
      const line = markerLine(item.brief, plan.marker);
      if (line === undefined || !CHANGED_PATH_RE.test(line)) {
        return { gate: "planGate", role: item.role, marker: plan.marker, hint: plan.hint };
      }
    }
    if (dynamic?.roles.has(item.role)) {
      const hit = dynamic.patterns.find((p) => p.test(item.allText));
      if (hit) {
        const line = markerLine(item.allText, dynamic.marker);
        if (line === undefined || !CHANGED_PATH_RE.test(line)) {
          return {
            gate: "dynamicGate",
            role: item.role,
            hit: hit.source,
            marker: dynamic.marker,
            hint: dynamic.hint,
          };
        }
      }
    }
    if (surface?.roles.has(item.role)) {
      const hit = surface.patterns.find((p) => p.test(item.allText));
      if (hit) {
        const line = markerLine(item.allText, surface.marker);
        if (line === undefined || !line.trim()) {
          return {
            gate: "surfaceGate",
            role: item.role,
            hit: hit.source,
            marker: surface.marker,
            hint: surface.hint,
          };
        }
      }
    }
  }
  return undefined;
}

export function formatDispatchGateBlock(block: DispatchGateBlock, isEn: boolean): string {
  const hint = block.hint ? ` ${block.hint}` : "";
  switch (block.gate) {
    case "planGate":
      return isEn
        ? `Plan gate: the brief for "${block.role}" lacks "${block.marker}<plan path or per-file changes>" (a file path on the same line).${hint}`
        : `改法清单闸：派给 ${block.role} 的任务书没写「${block.marker}<清单路径或逐文件改法>」（同一行要有文件路径）。${hint.trim()}`;
    case "dynamicGate":
      return isEn
        ? `Dynamic acceptance gate: the task for "${block.role}" starts services or runs full-chain acceptance (matched ${block.hit}) but lacks "${block.marker}<trigger> <changed file>" (a file path on the same line).${hint}`
        : `动态验收闸：派给 ${block.role} 的任务要起服务做动态验收（命中 ${block.hit}），但没写「${block.marker}<触发项> <对应改动文件>」（同一行内要有文件路径）。${hint.trim()}`;
    case "surfaceGate":
      return isEn
        ? `Surface gate: the task for "${block.role}" touches UI (matched ${block.hit}); logic coders do not do UI work. Split it to a UI role or write "${block.marker}<reason>".${hint}`
        : `工作面闸：派给 ${block.role} 的任务涉及界面（命中 ${block.hit}），逻辑类编码不做界面；拆给界面角色，或写「${block.marker}<理由>」。${hint.trim()}`;
  }
}

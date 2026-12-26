import type { SecretaryNoteKind, SecretaryNoteRecord } from "@mira/store-api";
import { AppError } from "../errors.ts";
import { resolveCanonicalProjectRoot } from "../mira-config.ts";
import { DEFAULT_SECRETARY_ID, type DispatchService } from "./dispatch-service.ts";

const MAX_NOTE_CHARS = 500;
/** Every note is sent each turn, so the list has to stay short. */
const MAX_NOTES_PER_KIND = 50;

export interface SaveNoteInput {
  /** Updates this note instead of adding one. */
  readonly id?: string;
  readonly kind?: SecretaryNoteKind;
  /** Project ID, name or path; omitted for a note about every project. */
  readonly project?: string;
  readonly text: string;
  readonly originSessionId?: string;
}

/** What the secretary must remember regardless of its conversation. */
export class SecretaryNotes {
  private readonly dispatch: DispatchService;
  private readonly now: () => number;

  constructor(dispatch: DispatchService, now: () => number) {
    this.dispatch = dispatch;
    this.now = now;
  }

  list(): Promise<readonly SecretaryNoteRecord[]> {
    return this.dispatch.getStore().listNotes(DEFAULT_SECRETARY_ID);
  }

  async get(id: string): Promise<SecretaryNoteRecord> {
    const note = (await this.list()).find((entry) => entry.id === id);
    if (!note) {
      throw new AppError("SECRETARY_NOTE_NOT_FOUND", -32602, `No secretary note "${id}".`);
    }
    return note;
  }

  async save(input: SaveNoteInput): Promise<SecretaryNoteRecord> {
    const text = input.text.trim();
    if (!text || text.length > MAX_NOTE_CHARS) {
      throw new AppError(
        "INVALID_PARAMS",
        -32602,
        `Note text must have 1 to ${MAX_NOTE_CHARS} characters.`,
      );
    }
    const existing = input.id ? await this.get(input.id) : undefined;
    const kind = existing?.kind ?? input.kind ?? "requirement";
    if (!existing) {
      const sameKind = (await this.list()).filter((note) => note.kind === kind);
      if (sameKind.length >= MAX_NOTES_PER_KIND) {
        throw new AppError(
          "SECRETARY_NOTE_LIMIT",
          -32602,
          `At most ${MAX_NOTES_PER_KIND} notes of kind "${kind}" are kept; remove one first.`,
        );
      }
    }
    const project = input.project?.trim()
      ? await this.dispatch.resolveVisibleWorkspace(input.project)
      : undefined;
    const now = this.now();
    // Autopilot reports canonical roots, so notes use them too and match behind symlinks.
    const cwd = project ? resolveCanonicalProjectRoot(project.path) : existing?.cwd;
    const projectName = project?.name ?? existing?.projectName;
    const note: SecretaryNoteRecord = {
      id: existing?.id ?? `snote_${crypto.randomUUID()}`,
      secretaryId: DEFAULT_SECRETARY_ID,
      kind,
      ...(cwd ? { cwd } : {}),
      ...(projectName ? { projectName } : {}),
      text,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    await this.dispatch.getStore().upsertNote(note);
    await this.changed("note_save", note, input.originSessionId);
    return note;
  }

  async remove(id: string, originSessionId?: string): Promise<SecretaryNoteRecord> {
    const note = await this.get(id);
    await this.dispatch.getStore().deleteNote(id);
    await this.changed("note_remove", note, originSessionId);
    return note;
  }

  private async changed(
    action: string,
    note: SecretaryNoteRecord,
    originSessionId: string | undefined,
  ): Promise<void> {
    await this.dispatch.recordAudit({
      ...(originSessionId ? { originSessionId } : {}),
      action,
      targetId: note.id,
      status: "executed",
      detail: { kind: note.kind, text: note.text },
    });
    this.dispatch.emitChanged();
  }
}

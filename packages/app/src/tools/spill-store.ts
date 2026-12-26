import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveMiraTmpDir } from "../mira-config.ts";

export interface OutputSpillRecord {
  readonly id: string;
  readonly label: string;
  readonly sessionId?: string;
  readonly filePath: string;
  readonly byteLength: number;
  readonly lineCount: number;
  readonly createdAt: number;
}

const MAX_TRACKED_SPILLS = 200;

/**
 * Shared registry for large command / eval outputs spilled to disk so models
 * can inspect slices via `read("proc://spill/<id>:100-200")` or `grep` over `proc://spill/<id>`.
 */
export class OutputSpillStore {
  private readonly records = new Map<string, OutputSpillRecord>();
  private nextSeq = 0;

  getSpillDir(): string {
    return path.join(resolveMiraTmpDir(), "output-spill");
  }

  registerSpill(params: {
    readonly id?: string;
    readonly label: string;
    readonly text: string;
    readonly sessionId?: string;
    readonly existingFilePath?: string;
  }): OutputSpillRecord {
    const id = params.id?.trim() || `spill_${++this.nextSeq}`;
    let filePath = params.existingFilePath;
    if (!filePath) {
      const dir = this.getSpillDir();
      fs.mkdirSync(dir, { recursive: true });
      filePath = path.join(dir, `${id}-${Date.now()}.log`);
      fs.writeFileSync(filePath, params.text, "utf8");
    }

    const normalized = params.text.replace(/\r\n/g, "\n");
    const lineCount =
      normalized.length === 0
        ? 0
        : (normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized).split(
            "\n",
          ).length;

    const record: OutputSpillRecord = {
      id,
      label: params.label,
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      filePath,
      byteLength: Buffer.byteLength(params.text, "utf8"),
      lineCount,
      createdAt: Date.now(),
    };

    this.records.set(id, record);
    if (this.records.size > MAX_TRACKED_SPILLS) {
      const oldestKey = this.records.keys().next().value;
      if (oldestKey) {
        const oldest = this.records.get(oldestKey);
        this.records.delete(oldestKey);
        if (oldest?.filePath) {
          void fs.promises.unlink(oldest.filePath).catch(() => {});
        }
      }
    }
    return record;
  }

  readSpill(id: string): {
    readonly record?: OutputSpillRecord;
    readonly text: string;
  } | null {
    const trimmed = id.trim();
    const rec = this.records.get(trimmed);
    if (rec && fs.existsSync(rec.filePath)) {
      return {
        record: rec,
        text: fs.readFileSync(rec.filePath, "utf8"),
      };
    }

    // Fallback: allow reading existing bash spill files in `os.tmpdir()/mira-bash-spill/` by filename
    for (const dir of [
      this.getSpillDir(),
      path.join(os.tmpdir(), "mira-bash-spill"),
    ]) {
      const candidate = path.join(dir, path.basename(trimmed));
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return {
          text: fs.readFileSync(candidate, "utf8"),
        };
      }
    }
    return null;
  }

  listSpills(sessionId?: string): readonly OutputSpillRecord[] {
    const all = [...this.records.values()];
    if (!sessionId) return all;
    return all.filter((r) => !r.sessionId || r.sessionId === sessionId);
  }
}

export const defaultOutputSpillStore = new OutputSpillStore();

import * as fs from "node:fs";
import * as path from "node:path";
import type {
  PrivacyDetector,
  PrivacyModelService,
  PrivacyModelState,
  PrivacyModelStatus,
} from "@mira/privacy-api";
import type { ModelSpan } from "./classifier.ts";
import { downloadSize, findLocal, installFile, missingFiles, type ModelFile } from "./files.ts";
import { SpanCache } from "./span-cache.ts";
import { PRIVACY_MODEL_KINDS, toFindings } from "./spans.ts";

const PROGRESS_MS = 300;

export interface ModelRunner {
  find(text: string, signal?: AbortSignal): Promise<readonly ModelSpan[]>;
  stop(): void;
}

export interface ModelInstallOptions {
  readonly id: string;
  readonly name: string;
  /** Findings the model is less sure of are dropped; each publisher recommends its own. */
  readonly minScore: number;
  readonly dir: string;
  readonly files: readonly ModelFile[];
  readonly localDirs: readonly string[];
  readonly runner: ModelRunner;
  readonly onChange: () => void;
}

/** One model: installed on demand, and a detector once every file is in place. */
export class ModelInstall {
  private enabled = false;
  private installed: boolean;
  private install: { readonly abort: AbortController; total: number; done: number } | undefined;
  private error: string | undefined;
  private readonly cache: SpanCache;
  readonly model: PrivacyDetector;

  constructor(readonly options: ModelInstallOptions) {
    this.installed = missingFiles(options.dir, options.files).length === 0;
    this.cache = new SpanCache(
      path.join(options.dir, "results.json"),
      options.files.map((f) => f.sha256).join(),
    );
    this.model = {
      // Part of the key findings are cached under, so each model has its own.
      id: `privacy-model/${options.id}`,
      kinds: PRIVACY_MODEL_KINDS,
      detect: async ({ text, kinds, signal }) => {
        if (!PRIVACY_MODEL_KINDS.some((k) => kinds.has(k.kind)) || !/\p{L}{2}/u.test(text)) return [];
        const key = this.cache.key(text);
        let spans = this.cache.get(key);
        if (!spans) {
          spans = await options.runner.find(text, signal);
          this.cache.set(key, spans);
        }
        return toFindings(text, spans, options.minScore);
      },
    };
  }

  get ready(): boolean {
    return this.installed;
  }

  status(): PrivacyModelState {
    const { id, name, files, dir, localDirs } = this.options;
    const missing = this.installed ? [] : missingFiles(dir, files);
    const toDownload = missing.filter((file) => !findLocal(file, localDirs));
    return {
      id,
      name,
      size: files.reduce((sum, f) => sum + downloadSize(f), 0),
      state: this.installed
        ? "ready"
        : this.install
          ? "installing"
          : this.error !== undefined
            ? "failed"
            : "missing",
      totalBytes: this.install?.total ?? toDownload.reduce((sum, f) => sum + downloadSize(f), 0),
      doneBytes: this.install?.done ?? 0,
      localCopy: toDownload.length < missing.length,
      ...(this.error !== undefined ? { error: this.error } : {}),
    };
  }

  /** Idempotent. Turning on installs in the background; `retry` clears an earlier failure. */
  setEnabled(enabled: boolean, retry = false): void {
    if (retry) this.error = undefined;
    if (enabled !== this.enabled) {
      this.enabled = enabled;
      if (!enabled) {
        this.install?.abort.abort();
      }
      this.options.onChange();
    }
    if (enabled && !this.installed && !this.install && this.error === undefined) void this.run();
  }

  async remove(): Promise<void> {
    this.setEnabled(false);
    this.installed = false;
    this.stop();
    this.error = undefined;
    this.cache.clear();
    await fs.promises.rm(this.options.dir, { recursive: true, force: true });
    this.options.onChange();
  }

  /** Lets the model go from memory. */
  stop(): void {
    this.options.runner.stop();
  }

  dispose(): void {
    this.install?.abort.abort();
    this.stop();
    this.cache.save();
  }

  private async run(): Promise<void> {
    const { dir, files, localDirs, onChange } = this.options;
    const install = { abort: new AbortController(), total: this.status().totalBytes, done: 0 };
    this.install = install;
    let reportedAt = 0;
    try {
      onChange();
      await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
      for (const file of missingFiles(dir, files)) {
        await installFile(dir, file, {
          localDirs,
          signal: install.abort.signal,
          onBytes: (count) => {
            install.done += count;
            // A local copy that turned out to differ is downloaded after all.
            install.total = Math.max(install.total, install.done);
            if (Date.now() - reportedAt < PROGRESS_MS) return;
            reportedAt = Date.now();
            onChange();
          },
        });
      }
      if (!install.abort.signal.aborted) this.installed = true;
    } catch (err) {
      if (!install.abort.signal.aborted) {
        this.error = err instanceof Error ? err.message : String(err);
        console.warn("[privacy-model] Install failed:", this.error);
      }
    } finally {
      this.install = undefined;
      onChange();
      // Turned back on while the aborted install was still winding down.
      if (install.abort.signal.aborted && this.enabled) this.setEnabled(true);
    }
  }
}

/** The models the user can pick from, of which one is in use. */
export class PrivacyModelManager implements PrivacyModelService {
  private enabled = false;
  private selected: ModelInstall;

  constructor(
    private readonly supported: boolean,
    private readonly models: readonly ModelInstall[],
  ) {
    this.selected = models[0]!;
  }

  /** While a newly picked model is still being installed, one already here keeps working. */
  get detector(): PrivacyDetector | undefined {
    if (!this.enabled) return undefined;
    return (this.selected.ready ? this.selected : this.models.find((m) => m.ready))?.model;
  }

  status(): PrivacyModelStatus {
    return {
      supported: this.supported,
      enabled: this.enabled,
      selected: this.selected.options.id,
      models: this.supported ? this.models.map((m) => m.status()) : [],
    };
  }

  configure(enabled: boolean, id: string, retry = false): void {
    if (!this.supported) return;
    const wasEnabled = this.enabled;
    this.enabled = enabled;
    this.selected = this.models.find((m) => m.options.id === id) ?? this.models[0]!;
    for (const model of this.models) {
      model.setEnabled(enabled && model === this.selected, retry && model === this.selected);
      if (wasEnabled && !enabled) model.stop();
    }
  }

  async remove(id?: string): Promise<void> {
    if (id === undefined || id === this.selected.options.id) this.configure(false, this.selected.options.id);
    for (const model of this.models) {
      if (id === undefined || model.options.id === id) await model.remove();
    }
  }

  dispose(): void {
    for (const model of this.models) model.dispose();
  }
}

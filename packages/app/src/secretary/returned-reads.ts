interface FileLines {
  readonly lines: Set<number>;
  readonly lastLine: number;
}

/** What an investigation already handed to the model, so the same content is not sent twice. */
export class ReturnedReads {
  private readonly calls = new Set<string>();
  private readonly files = new Map<string, FileLines>();

  hasCall(key: string): boolean {
    return this.calls.has(key);
  }

  addCall(key: string): void {
    this.calls.add(key);
  }

  hasLines(path: string, startLine: number, endLine: number): boolean {
    const known = this.files.get(path);
    if (!known) return false;
    const start = Math.max(1, Math.floor(startLine));
    const end = Math.min(known.lastLine, Math.floor(endLine));
    if (end < start) return false;
    for (let line = start; line <= end; line++) {
      if (!known.lines.has(line)) return false;
    }
    return true;
  }

  addLines(
    path: string,
    result: {
      readonly startLine: number;
      readonly content: string;
      readonly totalLines?: number;
    },
  ): void {
    if (!result.content) return;
    const known = this.files.get(path) ?? {
      lines: new Set<number>(),
      lastLine: result.totalLines ?? Number.POSITIVE_INFINITY,
    };
    const count = result.content.split(/(?<=\n)/).length;
    for (let i = 0; i < count; i++) known.lines.add(result.startLine + i);
    this.files.set(path, known);
  }
}

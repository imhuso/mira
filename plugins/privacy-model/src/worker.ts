import * as fs from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { classify } from "./classifier.ts";
import { LIBRARY_FILE, MODEL_FILE, TOKENIZER_FILE } from "./files.ts";
import { OrtSession } from "./ort.ts";
import { Tokenizer } from "./tokenizer.ts";

const THREADS = 4;

/**
 * Runs the model in its own process, so reading a long text never blocks Core and a crash in
 * native code cannot take Core down. One JSON request per line in, one reply per line out;
 * ends with stdin.
 */
export async function runPrivacyModelWorker(dir: string): Promise<void> {
  const tokenizer = new Tokenizer(fs.readFileSync(path.join(dir, TOKENIZER_FILE), "utf8"));
  const session = new OrtSession(path.join(dir, LIBRARY_FILE), path.join(dir, MODEL_FILE), THREADS);
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, text } = JSON.parse(line) as { id: number; text: string };
    let reply: object;
    try {
      reply = { id, spans: classify(tokenizer, session, text) };
    } catch (err) {
      reply = { id, error: err instanceof Error ? err.message : String(err) };
    }
    process.stdout.write(`${JSON.stringify(reply)}\n`);
  }
}

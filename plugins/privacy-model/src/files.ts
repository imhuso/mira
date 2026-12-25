import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

const REVISION = "7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4";
const MODEL_URL = `https://huggingface.co/QuantumNous/astrlink-guard/resolve/${REVISION}`;
const RUNTIME = "onnxruntime-osx-arm64-1.31.1";

export const LIBRARY_FILE = "libonnxruntime.dylib";
export const MODEL_FILE = "model_int8.onnx";
export const TOKENIZER_FILE = "tokenizer.json";

export interface ModelFile {
  readonly name: string;
  readonly size: number;
  readonly sha256: string;
  readonly url: string;
  /** Set when `url` is an archive holding the file; size and hash of the archive itself. */
  readonly archive?: { readonly member: string; readonly size: number; readonly sha256: string };
}

/** Everything is pinned by hash, so neither a changed download nor a local copy can differ. */
export const GUARD_FILES: readonly ModelFile[] = [
  {
    name: MODEL_FILE,
    size: 330_781,
    sha256: "0a070d3113615e33ba3b84d6bd486f663a377c04c4b056e7381732179f51832a",
    url: `${MODEL_URL}/int8/model_int8.onnx`,
  },
  {
    name: "model_int8.onnx_data",
    size: 37_124_608,
    sha256: "0ba34216ceead01e0ae2dfd8e46d52b67e7aee80b04f722d9b758613a91c0067",
    url: `${MODEL_URL}/int8/model_int8.onnx_data`,
  },
  {
    name: TOKENIZER_FILE,
    size: 1_502_881,
    sha256: "0cf3b235ef125658015a6c8026a5fe6f28088bf825101a990ec18a10200feef4",
    url: `${MODEL_URL}/int8/tokenizer.json`,
  },
  {
    name: LIBRARY_FILE,
    size: 44_797_256,
    sha256: "17500d6b1e37e70f43a2c57d94233a1bc29fbcb297be0a5f8c7c13184f3307ba",
    url: `https://github.com/microsoft/onnxruntime/releases/download/v1.31.1/${RUNTIME}.tgz`,
    archive: {
      member: `${RUNTIME}/lib/libonnxruntime.1.31.1.dylib`,
      size: 36_936_435,
      sha256: "2e1344a1926ee50eb25b38153cb6992c3567515aef0e677a1a520a1798896d6f",
    },
  },
];

const FILTER_REVISION = "935d86882f4b5dc6e0eef05aae48ae5ba0a82a7a";
export const FILTER_MODEL_FILE = "privacy-filter-q8-80efc1803eda.gguf";
export const FILTER_PROGRAM_FILE = "pf-serve";

export const FILTER_FILES: readonly ModelFile[] = [
  {
    name: FILTER_PROGRAM_FILE,
    size: 2_408_872,
    sha256: "3f734be73f986f7436c4d4edf9070fd83d20deb4df2f8c8c82c61ccb4e4ea21f",
    url: "https://github.com/yetone/magpie/releases/download/pf-v5/pf-serve-darwin-arm64.zip",
    archive: {
      member: FILTER_PROGRAM_FILE,
      size: 836_040,
      sha256: "ad4cd32db6cced9997534648fbfe2b0ec51f3f5133f727441d343a56021c5357",
    },
  },
  {
    name: FILTER_MODEL_FILE,
    size: 1_637_572_192,
    sha256: "80efc1803eda7c095a79741d2008c07e2e0a57b01bac8825fbeb448fd097998c",
    url: `https://huggingface.co/LocalAI-io/privacy-filter-GGUF/resolve/${FILTER_REVISION}/privacy-filter-q8.gguf`,
  },
];

export function localFilterDirs(home = os.homedir()): readonly string[] {
  const dir = path.join(home, ".cache/magpie/privacy-filter");
  return [dir, path.join(dir, "pf-v5-darwin-arm64")];
}

/** Folders where other apps on this Mac may already keep the same model revision. */
export function localGuardDirs(home = os.homedir()): readonly string[] {
  return [
    path.join(home, ".cache/magpie/astrlink-guard", REVISION.slice(0, 12)),
    path.join(
      home,
      ".cache/huggingface/hub/models--QuantumNous--astrlink-guard/snapshots",
      REVISION,
      "int8",
    ),
  ];
}

function hasFile(dir: string, file: ModelFile): boolean {
  return fs.statSync(path.join(dir, file.name), { throwIfNoEntry: false })?.size === file.size;
}

export function missingFiles(dir: string, files: readonly ModelFile[]): readonly ModelFile[] {
  return files.filter((file) => !hasFile(dir, file));
}

export function findLocal(file: ModelFile, dirs: readonly string[]): string | undefined {
  const dir = dirs.find((d) => hasFile(d, file));
  return dir && path.join(dir, file.name);
}

export function downloadSize(file: ModelFile): number {
  return file.archive?.size ?? file.size;
}

async function sha256Of(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function download(
  url: string,
  target: string,
  sha256: string,
  signal: AbortSignal,
  onBytes: (count: number) => void,
): Promise<void> {
  const response = await fetch(url, { signal });
  if (!response.ok || !response.body) throw new Error(`Download failed (HTTP ${response.status})`);
  const hash = createHash("sha256");
  const out = await fs.promises.open(target, "w", 0o600);
  try {
    for await (const chunk of response.body) {
      hash.update(chunk);
      await out.writeFile(chunk);
      onBytes(chunk.byteLength);
    }
  } finally {
    await out.close();
  }
  if (hash.digest("hex") !== sha256) throw new Error("Downloaded file failed its integrity check");
}

/** Puts one file in `dir`: copied when this Mac already has the same one, else downloaded. */
export async function installFile(
  dir: string,
  file: ModelFile,
  options: {
    readonly localDirs: readonly string[];
    readonly signal: AbortSignal;
    readonly onBytes: (count: number) => void;
  },
): Promise<void> {
  const temp = path.join(dir, `.${file.name}.${process.pid}.tmp`);
  const archive = `${temp}.archive`;
  try {
    const local = findLocal(file, options.localDirs);
    if (local) {
      // Shares the disk blocks where the file system can, so a copy takes no extra space.
      await fs.promises.copyFile(local, temp, fs.constants.COPYFILE_FICLONE);
      if ((await sha256Of(temp)) === file.sha256) {
        options.signal.throwIfAborted();
        await fs.promises.rename(temp, path.join(dir, file.name));
        return;
      }
    }
    if (file.archive) {
      await download(file.url, archive, file.archive.sha256, options.signal, options.onBytes);
      const unpacked = path.join(dir, `.unpack.${process.pid}`);
      await fs.promises.mkdir(unpacked, { recursive: true });
      try {
        await promisify(execFile)("/usr/bin/tar", ["-xf", archive, "-C", unpacked, file.archive.member]);
        await fs.promises.rename(path.join(unpacked, file.archive.member), temp);
      } finally {
        await fs.promises.rm(unpacked, { recursive: true, force: true });
      }
      if ((await sha256Of(temp)) !== file.sha256) {
        throw new Error("Unpacked file failed its integrity check");
      }
    } else {
      await download(file.url, temp, file.sha256, options.signal, options.onBytes);
    }
    options.signal.throwIfAborted();
    await fs.promises.rename(temp, path.join(dir, file.name));
  } finally {
    await fs.promises.rm(temp, { force: true });
    await fs.promises.rm(archive, { force: true });
  }
}

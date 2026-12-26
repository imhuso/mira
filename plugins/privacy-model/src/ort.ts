import { createRequire } from "node:module";

/**
 * Minimal binding to ONNX Runtime's C API through `bun:ffi`. The API is a table of function
 * pointers whose order is frozen by ONNX Runtime; the indexes below belong to API version 31.
 */
const API_VERSION = 31;
const FN = {
  GetErrorMessage: 2,
  CreateEnv: 3,
  CreateSession: 7,
  Run: 9,
  CreateSessionOptions: 10,
  SetIntraOpNumThreads: 24,
  CreateTensorWithDataAsOrtValue: 49,
  GetTensorMutableData: 51,
  CreateCpuMemoryInfo: 69,
  ReleaseStatus: 93,
  ReleaseValue: 96,
} as const;
const LOG_ERROR = 3;
const TENSOR_INT64 = 7;
const ALLOCATOR_ARENA = 1;
const MEM_DEFAULT = 0;

type Arg = number | bigint | NodeJS.TypedArray | null;
type NativeFn = (...args: Arg[]) => unknown;

interface BunFfi {
  dlopen(
    path: string,
    symbols: Record<string, { args: string[]; returns: string }>,
  ): { readonly symbols: Record<string, NativeFn> };
  CFunction(definition: { ptr: number; args: string[]; returns: string }): NativeFn;
  ptr(view: NodeJS.TypedArray): number;
  toArrayBuffer(pointer: number, offset: number, length: number): ArrayBuffer;
  readonly read: { ptr(pointer: number, offset: number): number };
  readonly CString: new (pointer: number) => { toString(): string };
}

const cstring = (text: string) => Buffer.from(`${text}\0`);

/** A token classifier taking input_ids, attention_mask and token_type_ids. */
export class OrtSession {
  private readonly ffi = createRequire(import.meta.url)("bun:ffi") as BunFfi;
  private readonly api: number;
  private readonly functions = new Map<number, NativeFn>();
  private readonly session: number;
  private readonly memory: number;
  private readonly inputNames = ["input_ids", "attention_mask", "token_type_ids"].map(cstring);
  private readonly outputName = cstring("logits");

  constructor(library: string, model: string, threads: number) {
    const base = this.ffi
      .dlopen(library, { OrtGetApiBase: { args: [], returns: "ptr" } })
      .symbols.OrtGetApiBase!() as number;
    const getApi = this.ffi.CFunction({
      ptr: this.ffi.read.ptr(base, 0),
      args: ["u32"],
      returns: "ptr",
    });
    this.api = getApi(API_VERSION) as number;
    if (!this.api) throw new Error("ONNX Runtime does not provide the expected API version");

    const env = this.create((out) =>
      this.call(FN.CreateEnv, ["i32", "ptr", "ptr"], LOG_ERROR, cstring("mira"), out),
    );
    const options = this.create((out) => this.call(FN.CreateSessionOptions, ["ptr"], out));
    this.call(FN.SetIntraOpNumThreads, ["ptr", "i32"], options, threads);
    this.session = this.create((out) =>
      this.call(FN.CreateSession, ["ptr", "ptr", "ptr", "ptr"], env, cstring(model), options, out),
    );
    this.memory = this.create((out) =>
      this.call(FN.CreateCpuMemoryInfo, ["i32", "i32", "ptr"], ALLOCATOR_ARENA, MEM_DEFAULT, out),
    );
  }

  /** Scores per token, `labels` of them for each id. */
  run(ids: readonly number[], labels: number): Float32Array {
    const n = ids.length;
    const shape = BigInt64Array.of(1n, BigInt(n));
    const data = [
      BigInt64Array.from(ids, BigInt),
      new BigInt64Array(n).fill(1n),
      new BigInt64Array(n),
    ];
    const inputs: number[] = [];
    let output = 0;
    try {
      for (const tensor of data) {
        inputs.push(
          this.create((out) =>
            this.call(
              FN.CreateTensorWithDataAsOrtValue,
              ["ptr", "ptr", "u64", "ptr", "u64", "i32", "ptr"],
              this.memory, tensor, tensor.byteLength, shape, shape.length, TENSOR_INT64, out,
            ),
          ),
        );
      }
      const names = this.pointers(this.inputNames.map((name) => this.ffi.ptr(name)));
      output = this.create((out) =>
        this.call(
          FN.Run,
          ["ptr", "ptr", "ptr", "ptr", "u64", "ptr", "u64", "ptr"],
          this.session, null, names, this.pointers(inputs), inputs.length,
          this.pointers([this.ffi.ptr(this.outputName)]), 1, out,
        ),
      );
      const scores = this.create((out) =>
        this.call(FN.GetTensorMutableData, ["ptr", "ptr"], output, out),
      );
      // Copied: the memory belongs to the output, released below.
      return new Float32Array(this.ffi.toArrayBuffer(scores, 0, n * labels * 4).slice(0));
    } finally {
      for (const value of [...inputs, output]) if (value) this.release(FN.ReleaseValue, value);
    }
  }

  private pointers(values: readonly number[]): BigUint64Array {
    return BigUint64Array.from(values, BigInt);
  }

  private create(make: (out: BigUint64Array) => void): number {
    const out = new BigUint64Array(1);
    make(out);
    return Number(out[0]);
  }

  private call(index: number, args: string[], ...values: Arg[]): void {
    const status = this.fn(index, args, "ptr")(...values) as number | null;
    if (!status) return;
    const message = this.fn(FN.GetErrorMessage, ["ptr"], "ptr")(status) as number;
    const text = new this.ffi.CString(message).toString();
    this.release(FN.ReleaseStatus, status);
    throw new Error(`ONNX Runtime: ${text}`);
  }

  private release(index: number, value: number): void {
    this.fn(index, ["ptr"], "void")(value);
  }

  private fn(index: number, args: string[], returns: string): NativeFn {
    let fn = this.functions.get(index);
    if (!fn) {
      fn = this.ffi.CFunction({ ptr: this.ffi.read.ptr(this.api, index * 8), args, returns });
      this.functions.set(index, fn);
    }
    return fn;
  }
}

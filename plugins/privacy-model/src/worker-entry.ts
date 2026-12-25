import { runPrivacyModelWorker } from "./worker.ts";

await runPrivacyModelWorker(process.argv[2]!);

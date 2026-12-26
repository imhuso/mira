import {
  runAgyDenyBuiltinHook,
  runAgyReadOnlyHook,
} from "./agy-runtime.ts";

if (process.argv[2] === "--deny-builtin") {
  runAgyDenyBuiltinHook();
} else {
  await runAgyReadOnlyHook(process.argv[2] ?? "");
}

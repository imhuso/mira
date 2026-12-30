/**
 * JavaScript for Automation, run by the system's own interpreter so it works the same whatever
 * runtime hosts Core. Arguments: a service name only the target sandbox may look up, and a control
 * name no sandbox was granted. Sandboxes that allow every name fail the control check, and
 * unsandboxed processes are allowed both.
 *
 * `sandbox_check` is variadic: on arm64 the filter value is read from the stack, which is the ninth
 * parameter here; on x86_64 it is read from the fourth.
 */
export const REAPER_SCRIPT = `
function run(argv) {
  const marker = argv[0];
  const control = argv[1];
  const MAX_PIDS = 65536;
  const pointer = "void *";
  ObjC.import("Foundation");
  ObjC.bindFunction("sandbox_check", ["int", ["int", "char *", "int", "char *", pointer, pointer, pointer, pointer, "char *"]]);
  ObjC.bindFunction("kill", ["int", ["int", "int"]]);
  ObjC.bindFunction("proc_listallpids", ["int", [pointer, "int"]]);
  const GLOBAL_NAME = 2;
  const allowed = (pid, name) =>
    $.sandbox_check(pid, "mach-lookup", GLOBAL_NAME, name, $(), $(), $(), $(), name) === 0;
  const deadline = Date.now() + 15000;
  let quiet = 0;
  while (Date.now() < deadline) {
    const data = $.NSMutableData.dataWithLength(4 * MAX_PIDS);
    const count = $.proc_listallpids(data.mutableBytes, 4 * MAX_PIDS);
    if (count <= 0) return "failed";
    const bytes = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(
      data.subdataWithRange($.NSMakeRange(0, 4 * count)), $.NSISOLatin1StringEncoding));
    let found = 0;
    for (let i = 0; i + 3 < bytes.length; i += 4) {
      const pid = bytes.charCodeAt(i) | (bytes.charCodeAt(i + 1) << 8) | (bytes.charCodeAt(i + 2) << 16);
      if (pid > 1 && allowed(pid, marker) && !allowed(pid, control)) {
        $.kill(pid, 9);
        found++;
      }
    }
    // A child forked while the list was read shows up in the next pass.
    quiet = found === 0 ? quiet + 1 : 0;
    if (quiet === 2) return "clean";
  }
  return "busy";
}
`;

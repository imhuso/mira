/**
 * Permission analysis for PowerShell commands.
 *
 * A long-lived PowerShell process (the same executable that runs commands)
 * parses the text with `System.Management.Automation.Language.Parser` — it never
 * executes it. The syntax tree is rewritten into the equivalent POSIX command
 * line, which every existing Bash-based check already understands. Anything that
 * cannot be determined statically is reported as `unverifiable` and carries a
 * marker that those checks treat as a mutation outside the workspace.
 */
import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { powerShellScriptInvocation, shellDialect } from "./shell.ts";

export interface ShellAnalysis {
  /** POSIX equivalent of the command, for the existing checks. */
  readonly text: string;
  /** Why the command cannot be statically verified, if it cannot. */
  readonly unverifiable?: string;
}

interface PsArg {
  /** Parameter name without the dash. */
  readonly p?: string;
  /** Constant value(s). */
  readonly v?: readonly string[];
  /** Script block. */
  readonly b?: boolean;
  /** Not statically known. */
  readonly d?: boolean;
  /** Value attached to the parameter with a colon (`-Raw:$true`). */
  readonly a?: PsArg;
}

interface PsRedirect {
  readonly t: string | null;
  readonly discard: boolean;
}

export interface PsCommand {
  readonly n: string | null;
  readonly expression: boolean;
  readonly pipe: boolean;
  readonly args: readonly PsArg[];
  readonly redirs: readonly PsRedirect[];
}

export interface PsParseResult {
  readonly flags: readonly string[];
  readonly commands: readonly PsCommand[];
}

const PARSER_SCRIPT = String.raw`
$ErrorActionPreference='Stop'
$aliases=@{}
Get-Alias | ForEach-Object { $aliases[$_.Name.ToLowerInvariant()]=$_.Definition }
function Get-Values($e) {
  if ($e -is [System.Management.Automation.Language.StringConstantExpressionAst]) { return ,@([string]$e.Value) }
  if ($e -is [System.Management.Automation.Language.ConstantExpressionAst]) { return ,@([string]$e.Value) }
  if ($e -is [System.Management.Automation.Language.VariableExpressionAst]) {
    $n=$e.VariablePath.UserPath.ToLowerInvariant()
    if ($n -eq 'true' -or $n -eq 'false' -or $n -eq 'null') { return ,@('$' + $n) }
    return $null
  }
  if ($e -is [System.Management.Automation.Language.ArrayLiteralAst]) {
    $all=@()
    foreach ($item in $e.Elements) { $v=Get-Values $item; if ($null -eq $v) { return $null }; $all+=$v }
    return ,$all
  }
  return $null
}
function Get-Arg($e) {
  if ($e -is [System.Management.Automation.Language.ScriptBlockExpressionAst]) { return @{b=$true} }
  $v=Get-Values $e
  if ($null -eq $v) { return @{d=$true} }
  return @{v=@($v)}
}
function Get-Redirects($list) {
  $out=@()
  foreach ($r in $list) {
    if ($r -isnot [System.Management.Automation.Language.FileRedirectionAst]) { continue }
    $loc=$r.Location
    if ($loc -is [System.Management.Automation.Language.VariableExpressionAst] -and $loc.VariablePath.UserPath -eq 'null') {
      $out+=@{t=$null;discard=$true}; continue
    }
    $v=Get-Values $loc
    if ($null -eq $v) { $out+=@{t=$null;discard=$false} } else { $out+=@{t=[string]$v[0];discard=$false} }
  }
  return ,$out
}
# Callers must not wrap Get-Redirects in @(): it already returns one array.
while ($null -ne ($line=[Console]::In.ReadLine())) {
  try {
    $src=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line))
    $tokens=$null; $errors=$null
    $ast=[System.Management.Automation.Language.Parser]::ParseInput($src,[ref]$tokens,[ref]$errors)
    $flags=@(); $commands=@()
    if ($errors.Count -gt 0) { $flags+='parse-error' }
    foreach ($t in $tokens) { if ($t.Text -eq '--%') { $flags+='stop-parsing' } }
    foreach ($node in $ast.FindAll({ $true }, $true)) {
      if ($node -is [System.Management.Automation.Language.InvokeMemberExpressionAst]) { $flags+='method-call' }
      elseif ($node -is [System.Management.Automation.Language.FunctionDefinitionAst]) { $flags+='function-definition' }
      elseif ($node.GetType().Name -eq 'TypeDefinitionAst' -or $node.GetType().Name -eq 'UsingStatementAst') { $flags+='type-or-using' }
      elseif ($node -is [System.Management.Automation.Language.VariableExpressionAst]) {
        if ($node.VariablePath.IsDriveQualified -and @('env','variable') -notcontains $node.VariablePath.DriveName.ToLowerInvariant()) { $flags+='provider-variable' }
      }
      elseif ($node -is [System.Management.Automation.Language.CommandExpressionAst]) {
        if ($node.Redirections.Count -gt 0) {
          $commands+=@{n=$null;expression=$true;pipe=$false;args=@();redirs=(Get-Redirects $node.Redirections)}
        }
      }
      elseif ($node -is [System.Management.Automation.Language.CommandAst]) {
        $name=$node.GetCommandName()
        if ($null -ne $name) {
          $seen=0
          while ($aliases.ContainsKey($name.ToLowerInvariant()) -and $seen -lt 5) { $name=$aliases[$name.ToLowerInvariant()]; $seen++ }
        }
        $list=@()
        for ($i=1; $i -lt $node.CommandElements.Count; $i++) {
          $el=$node.CommandElements[$i]
          if ($el -is [System.Management.Automation.Language.CommandParameterAst]) {
            $entry=@{p=$el.ParameterName}
            if ($null -ne $el.Argument) { $entry.a=Get-Arg $el.Argument }
            $list+=$entry
          } elseif ($el -is [System.Management.Automation.Language.VariableExpressionAst] -and $el.Splatted) {
            $flags+='splatting'; $list+=@{d=$true}
          } else { $list+=Get-Arg $el }
        }
        $pipe=$false
        $parent=$node.Parent
        if ($parent -is [System.Management.Automation.Language.PipelineAst]) { $pipe=$parent.PipelineElements.IndexOf($node) -gt 0 }
        $commands+=@{n=$name;expression=$false;pipe=$pipe;args=@($list);redirs=(Get-Redirects $node.Redirections)}
      }
    }
    $json=ConvertTo-Json -InputObject @{flags=@($flags);commands=@($commands)} -Depth 8 -Compress
  } catch {
    $json='{"flags":["parser-error"],"commands":[]}'
  }
  [Console]::Out.WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)))
}
`;

const PARSE_TIMEOUT_MS = 15_000;

interface ParserProcess {
  readonly child: ChildProcessByStdio<Writable, Readable, null>;
  readonly pending: ((line: string | null) => void)[];
}

let parser: ParserProcess | undefined;

function startParser(): ParserProcess {
  const invocation = powerShellScriptInvocation(PARSER_SCRIPT);
  const child = spawn(invocation.file, [...invocation.args], {
    env: { ...process.env, ...invocation.env },
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
  const current: ParserProcess = { child, pending: [] };
  let buffer = "";
  const fail = (): void => {
    if (parser === current) parser = undefined;
    for (const done of current.pending.splice(0)) done(null);
  };
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      current.pending.shift()?.(buffer.slice(0, newline).trim());
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
    }
    if (current.pending.length === 0) idle(current);
  });
  child.on("error", fail);
  child.on("close", fail);
  child.stdin.on("error", fail);
  return current;
}

/** An idle parser must not keep Core (or a test run) alive. */
function idle(current: ParserProcess): void {
  current.child.unref();
  (current.child.stdin as Writable & { unref?(): void }).unref?.();
  (current.child.stdout as Readable & { unref?(): void }).unref?.();
}

function busy(current: ParserProcess): void {
  current.child.ref();
  (current.child.stdin as Writable & { ref?(): void }).ref?.();
  (current.child.stdout as Readable & { ref?(): void }).ref?.();
}

export function disposePowerShellParser(): void {
  parser?.child.kill();
  parser = undefined;
}

async function parsePowerShell(source: string): Promise<PsParseResult | null> {
  const current = (parser ??= startParser());
  busy(current);
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Executor form: tsconfig lib (ES2023) predates Promise.withResolvers.
  const line = await new Promise<string | null>((resolve) => {
    current.pending.push(resolve);
    timer = setTimeout(() => {
      // A stuck parser would answer later requests out of order.
      current.child.kill();
      if (parser === current) parser = undefined;
      for (const done of current.pending.splice(0)) done(null);
    }, PARSE_TIMEOUT_MS);
    current.child.stdin.write(`${Buffer.from(source, "utf8").toString("base64")}\n`);
  });
  clearTimeout(timer);
  if (!line) return null;
  try {
    return JSON.parse(Buffer.from(line, "base64").toString("utf8")) as PsParseResult;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Translation
// ---------------------------------------------------------------------------

/**
 * Stands for "something we cannot see". The relative `rm` makes it a mutation in
 * the current directory; the redirect makes it a write outside every workspace.
 */
export const UNVERIFIABLE_MARKER =
  'rm "./.mira-unverifiable" > "/mira-unverifiable-powershell-command"';

const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
const quotePath = (value: string): string => quote(value.replaceAll("\\", "/"));

const words = (list: string): Record<string, true> =>
  Object.fromEntries(list.split(" ").map((word) => [word, true] as const));

/**
 * Parameters of one cmdlet: those that take a value, the switches, and the
 * parameters that positional arguments fill, in order.
 */
type ParameterSpec = readonly [values: string, switches: string, positions: string];

const CONTENT: ParameterSpec = [
  "path literalpath value filter include exclude encoding stream delimiter",
  "force nonewline passthru asbytestream",
  "path value",
];
const TRANSFER: ParameterSpec = [
  "path literalpath destination filter include exclude",
  "force passthru recurse container",
  "path destination",
];
const LOCATION: ParameterSpec = ["path literalpath stackname", "passthru", "path"];
const NEW_ITEM: ParameterSpec = ["path name itemtype value", "force", "path"];
const WEB: ParameterSpec = [
  "uri method body headers contenttype useragent outfile infile timeoutsec maximumredirection " +
    "websession sessionvariable authentication token custommethod form maximumretrycount " +
    "retryintervalsec statuscodevariable responseheadersvariable",
  "usebasicparsing passthru skipcertificatecheck skiphttperrorcheck followrellink resume " +
    "disablekeepalive usedefaultcredentials",
  "uri",
];

/** Every cmdlet whose arguments are inspected. An unlisted parameter makes it unverifiable. */
const SPECS: Readonly<Record<string, ParameterSpec>> = {
  "remove-item": ["path literalpath filter include exclude stream", "recurse force", "path"],
  "set-content": CONTENT,
  "add-content": CONTENT,
  "clear-content": ["path literalpath filter include exclude stream", "force", "path"],
  "out-file": ["filepath literalpath encoding width inputobject", "append force noclobber nonewline", "filepath encoding"],
  "tee-object": ["filepath literalpath variable inputobject encoding", "append", "filepath"],
  "export-csv": [
    "path literalpath inputobject delimiter encoding usequotes quotefields",
    "append force noclobber notypeinformation includetypeinformation noheader useculture",
    "path delimiter",
  ],
  "export-clixml": ["path literalpath inputobject depth encoding", "force noclobber", "path"],
  "new-item": NEW_ITEM,
  mkdir: NEW_ITEM,
  "move-item": TRANSFER,
  "copy-item": TRANSFER,
  "rename-item": ["path literalpath newname", "force passthru", "path newname"],
  "get-content": [
    "path literalpath readcount totalcount tail encoding filter include exclude delimiter stream",
    "force raw wait asbytestream",
    "path",
  ],
  "import-csv": ["path literalpath delimiter header encoding", "useculture", "path delimiter"],
  "import-clixml": ["path literalpath first skip", "includetotalcount", "path"],
  "get-filehash": ["path literalpath algorithm inputstream", "", "path"],
  "format-hex": ["path literalpath inputobject encoding count offset", "raw", "path"],
  "select-string": [
    "pattern path literalpath inputobject include exclude encoding context culture",
    "simplematch casesensitive quiet list notmatch allmatches noemphasis raw",
    "pattern path",
  ],
  "get-childitem": [
    "path literalpath filter include exclude depth attributes",
    "recurse force name directory file hidden readonly system followsymlink",
    "path filter",
  ],
  "get-item": ["path literalpath filter include exclude stream", "force", "path"],
  "get-itemproperty": ["path literalpath name filter include exclude", "", "path name"],
  "get-acl": ["path literalpath inputobject filter include exclude", "audit", "path"],
  "resolve-path": ["path literalpath relativebasepath", "relative force", "path"],
  "test-path": ["path literalpath filter include exclude pathtype newerthan olderthan", "isvalid", "path"],
  "compare-object": [
    "referenceobject differenceobject syncwindow property culture",
    "casesensitive excludedifferent includeequal passthru",
    "referenceobject differenceobject",
  ],
  "set-location": LOCATION,
  "push-location": LOCATION,
  "pop-location": LOCATION,
  "invoke-webrequest": WEB,
  "invoke-restmethod": WEB,
};

const COMMON_VALUES =
  "erroraction warningaction informationaction errorvariable warningvariable " +
  "informationvariable outvariable outbuffer pipelinevariable progressaction";
const COMMON_SWITCHES = "verbose debug whatif confirm";

const PARAMETER_ALIASES: Readonly<Record<string, string>> = {
  lp: "literalpath",
  pspath: "literalpath",
  ea: "erroraction",
  wa: "warningaction",
  infa: "informationaction",
  ev: "errorvariable",
  wv: "warningvariable",
  iv: "informationvariable",
  ov: "outvariable",
  ob: "outbuffer",
  pv: "pipelinevariable",
  proga: "progressaction",
  wi: "whatif",
  cf: "confirm",
  vb: "verbose",
  db: "debug",
};

interface Bound {
  readonly named: Map<string, PsArg>;
  readonly switches: Set<string>;
  readonly positional: PsArg[];
}

/** PowerShell accepts any unambiguous parameter prefix, plus a few aliases. */
function bind(t: Translation, cmdlet: string, args: readonly PsArg[]): Bound {
  const [values, switches, positions] = SPECS[cmdlet]!;
  const valueNames = `${values} ${COMMON_VALUES}`.split(" ");
  const switchNames = `${switches} ${COMMON_SWITCHES}`.split(" ").filter(Boolean);
  const all = [...valueNames, ...switchNames];
  const bound: Bound = { named: new Map(), switches: new Set(), positional: [] };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.p === undefined) {
      bound.positional.push(arg);
      continue;
    }
    const raw = arg.p.toLowerCase();
    let name = Object.hasOwn(PARAMETER_ALIASES, raw) ? PARAMETER_ALIASES[raw]! : raw;
    if (cmdlet === "get-content" && (name === "first" || name === "head")) name = "totalcount";
    if (cmdlet === "get-content" && name === "last") name = "tail";
    // Declared aliases of -Recurse, which the prefix rule would find ambiguous.
    if (cmdlet === "get-childitem" && (name === "r" || name === "s")) name = "recurse";
    if (!all.includes(name)) {
      const matches = all.filter((candidate) => candidate.startsWith(name));
      if (matches.length === 1) name = matches[0]!;
      else t.flag(`unknown parameter -${arg.p} of ${cmdlet}`);
    }
    const next = args[i + 1];
    if (switchNames.includes(name)) {
      const value = arg.a?.v?.[0];
      if (arg.a && value !== "$true" && value !== "$false") t.flag(`dynamic value of -${arg.p}`);
      if (value !== "$false") bound.switches.add(name);
    } else if (arg.a) {
      bound.named.set(name, arg.a);
    } else if (!next || next.p !== undefined) {
      bound.switches.add(name);
    } else {
      bound.named.set(name, next);
      i++;
    }
  }
  const free = positions
    .split(" ")
    .filter(
      (slot) =>
        slot !== "" &&
        !bound.named.has(slot) &&
        !((slot === "path" || slot === "filepath") && pathArg(bound)),
    );
  if (bound.positional.length > free.length) t.flag(`unexpected positional argument of ${cmdlet}`);
  return bound;
}

/** Restores the file system path behind a provider or device prefix. */
const plainPath = (value: string): string =>
  value
    .replace(/^(?:microsoft\.powershell\.core\\)?filesystem::/i, "")
    .replace(/^[\\/]{2}[?.][\\/](?=[a-z]:)/i, "")
    .replace(/^[\\/]{2}[?.][\\/]unc[\\/]/i, "\\\\");

class Translation {
  reason: string | undefined;

  flag(reason: string): void {
    this.reason ??= reason;
  }

  /** Constant values of `arg`, flagging anything that is not statically known. */
  values(arg: PsArg | undefined, what: string): readonly string[] {
    if (arg?.v) return arg.v;
    this.flag(`dynamic or missing ${what}`);
    return [];
  }

  /** A cmdlet path argument, quoted for the translated command line. */
  path(value: string): string {
    const plain = plainPath(value);
    if (/^[\w.\\]+::|^[\\/]{2}[?.][\\/]/.test(plain)) this.flag(`unrecognised path ${value}`);
    if (REGISTRY_PATH_RE.test(plain)) this.flag("touches the registry");
    // Past a drive letter a colon names a provider drive (`env:`, `Temp:`) or an NTFS stream.
    if (plain.includes(":", /^[a-z]:/i.test(plain) ? 2 : 0)) {
      this.flag(`${value} is not a plain file system path`);
    }
    return quotePath(plain);
  }
}

/**
 * Cmdlets that neither change anything nor read files. Any other `Verb-Noun`
 * that is not translated is unverifiable.
 */
const HARMLESS = words(
  "write-output write-host write-error write-warning write-verbose write-debug write-information " +
    "write-progress select-object sort-object measure-object group-object format-table " +
    "format-list format-wide format-custom out-string out-null out-host out-default " +
    "convertto-json convertfrom-json convertto-csv convertfrom-csv convertto-html convertto-xml " +
    "get-date get-location join-path split-path get-command get-process get-member start-sleep " +
    "get-unique get-service get-help get-host get-culture get-random new-timespan get-alias " +
    "get-module get-psdrive get-executionpolicy wait-process clear-host",
);

const RISKY: Readonly<Record<string, string>> = {
  "invoke-expression": "Invoke-Expression runs text built at runtime",
  "invoke-command": "Invoke-Command runs a script block elsewhere",
  "start-process": "Start-Process launches a detached program",
  "set-executionpolicy": "changes the execution policy",
  "set-itemproperty": "changes a registry or item property",
  "new-itemproperty": "changes a registry or item property",
  "remove-itemproperty": "changes a registry or item property",
  "clear-itemproperty": "changes a registry or item property",
  "set-item": "changes a provider item",
  "set-alias": "redefines a command name",
  "new-alias": "redefines a command name",
  "import-module": "loads code",
  "add-type": "compiles and loads code",
  "new-object": "creates arbitrary objects",
  "invoke-item": "opens a file with its default program",
  "invoke-wmimethod": "invokes a system method",
  "invoke-cimmethod": "invokes a system method",
  "stop-computer": "shuts the machine down",
  "restart-computer": "restarts the machine",
  "format-volume": "formats a disk",
  "clear-disk": "erases a disk",
  "register-scheduledtask": "installs a scheduled task",
  "new-service": "installs a service",
  reg: "changes the registry",
  regedit: "changes the registry",
  schtasks: "installs a scheduled task",
};

const REGISTRY_PATH_RE = /^(?:registry::|hk(?:lm|cu|cr|u|cc|ey_)[:\\/_]?|cert:|wsman:)/i;

const pathArg = (bound: Bound): PsArg | undefined =>
  bound.named.get("path") ?? bound.named.get("literalpath") ?? bound.named.get("filepath");

const paths = (t: Translation, bound: Bound): string[] =>
  t.values(pathArg(bound) ?? bound.positional[0], "path").map((value) => t.path(value));

/** Second path of a move, copy or rename: named, or the positional after the source. */
const target = (t: Translation, bound: Bound, parameter: string): string[] =>
  t
    .values(bound.named.get(parameter) ?? bound.positional[pathArg(bound) ? 0 : 1], parameter)
    .map((value) => t.path(value));

function translateCmdlet(t: Translation, name: string, command: PsCommand): string {
  if (name === "foreach-object" || name === "where-object") {
    // A string member name (`% Delete`) calls a method on whatever is piped in.
    if (name === "foreach-object" && command.args.some((a) => !a.b)) {
      t.flag("ForEach-Object calls a member by name");
    }
    return "echo";
  }
  const bound = bind(t, name, command.args);
  const recurse = bound.switches.has("recurse") ? " -r" : "";
  const force = bound.switches.has("force") ? " -f" : "";
  switch (name) {
    case "remove-item":
      return `rm${recurse}${force} ${paths(t, bound).join(" ")}`;
    case "set-content":
    case "add-content":
    case "out-file":
    case "clear-content":
    case "tee-object":
    case "export-csv":
    case "export-clixml":
      return `tee ${paths(t, bound).join(" ")}`;
    case "new-item":
    case "mkdir": {
      const type = bound.named.get("itemtype")?.v?.[0] ?? "";
      const directory = name === "mkdir" || type.toLowerCase().startsWith("dir");
      if (bound.named.has("value") && !directory) t.values(bound.named.get("value"), "link target");
      if (/link|junction/i.test(type)) t.flag("creates a link");
      const leaf = bound.named.get("name");
      const parent = pathArg(bound) ?? bound.positional[0];
      const targets = leaf
        ? (parent ? t.values(parent, "path") : ["."]).flatMap((dir) =>
            t.values(leaf, "name").map((value) => t.path(`${dir}/${value}`)),
          )
        : paths(t, bound);
      return `${directory ? "mkdir" : "tee"} ${targets.join(" ")}`;
    }
    case "move-item":
    case "copy-item": {
      const verb = name === "move-item" ? "mv" : `cp${recurse}`;
      return `${verb} ${paths(t, bound).join(" ")} ${target(t, bound, "destination").join(" ")}`;
    }
    case "rename-item":
      return `mv ${paths(t, bound).join(" ")} ${target(t, bound, "newname").join(" ")}`;
    case "get-content":
    case "import-csv":
    case "import-clixml":
    case "get-filehash":
      return `cat ${paths(t, bound).join(" ")}`;
    // These also take pipeline input, so a missing path is normal.
    case "format-hex":
    case "get-item":
    case "get-itemproperty":
    case "get-acl":
    case "resolve-path":
    case "test-path": {
      if (!pathArg(bound) && !bound.positional[0]) return "echo";
      // A secret path must reach the secret check; an existence test reads nothing.
      return `${name === "test-path" ? "test" : "cat"} ${paths(t, bound).join(" ")}`;
    }
    case "compare-object": {
      const values = [
        bound.named.get("referenceobject"),
        bound.named.get("differenceobject"),
        ...bound.positional,
      ].flatMap((arg) => arg?.v ?? []);
      return values.length ? `cat ${values.map((value) => t.path(value)).join(" ")}` : "echo";
    }
    case "select-string": {
      const pattern = bound.named.get("pattern") ?? bound.positional[0];
      const file =
        bound.named.get("path") ??
        bound.named.get("literalpath") ??
        bound.positional[bound.named.has("pattern") ? 0 : 1];
      if (!file) return `grep ${quote(pattern?.v?.[0] ?? "")}`;
      return `grep ${quote(pattern?.v?.[0] ?? "")} ${t
        .values(file, "path")
        .map((value) => t.path(value))
        .join(" ")}`;
    }
    case "get-childitem":
      return pathArg(bound) || bound.positional[0] ? `ls ${paths(t, bound).join(" ")}` : "ls";
    case "set-location":
    case "push-location":
      return `cd ${paths(t, bound).join(" ")}`;
    case "pop-location":
      t.flag("returns to a directory that is only known at runtime");
      return "cd -";
    case "invoke-webrequest":
    case "invoke-restmethod": {
      const uri = t.values(bound.named.get("uri") ?? bound.positional[0], "URL");
      const out = bound.named.get("outfile");
      const input = bound.named.get("infile");
      const method = bound.named.get("method")?.v?.[0];
      return [
        "curl",
        method ? `-X ${quote(method.toUpperCase())}` : "",
        bound.named.has("body") ? `-d ${quote(bound.named.get("body")?.v?.[0] ?? "body")}` : "",
        input ? `-T ${t.values(input, "input file").map((value) => t.path(value)).join(" ")}` : "",
        uri.map(quote).join(" "),
        out ? `-o ${t.values(out, "output file").map((value) => t.path(value)).join(" ")}` : "",
      ]
        .filter(Boolean)
        .join(" ");
    }
    default:
      return "echo";
  }
}

const TRANSLATED = words(`${Object.keys(SPECS).join(" ")} foreach-object where-object`);

/** Windows programs that change the system or run code, whatever their arguments. */
const DANGEROUS_PROGRAMS = words(
  "diskpart format takeown rundll32 mshta wscript cscript regsvr32 msiexec runas shutdown " +
    "forfiles setx pnputil reagentc wbadmin auditpol secedit cmdkey mountvol subst installutil " +
    "regasm odbcconf psexec at logoff",
);

const SC_QUERIES = words(
  "query queryex qc qdescription qfailure enumdepend getdisplayname getkeyname sdshow",
);
/** `net <word>` on its own only lists. */
const NET_LISTINGS = words("accounts group localgroup session share start use user");

/**
 * Windows programs that are dangerous except in the listed reporting forms
 * (per their `/?` help). Arguments arrive lower-cased.
 */
const READ_ONLY_FORMS: Readonly<Record<string, (args: readonly string[]) => boolean>> = {
  // /L lists what would happen and changes nothing.
  robocopy: (args) => args.includes("/l"),
  bcdedit: (args) => args.length === 0 || args[0] === "/enum" || args[0] === "/v",
  vssadmin: (args) => args[0] === "list",
  wmic: (args) =>
    args.some((arg) => arg === "get" || arg === "list") &&
    !args.some((arg) => /^(?:call|delete|create|set)$|^\/(?:output|append|record)/.test(arg)),
  sc: (args) => Object.hasOwn(SC_QUERIES, args.find((arg) => !arg.startsWith("\\\\")) ?? ""),
  net: (args) =>
    args[0] === "view" ||
    args[0] === "statistics" ||
    (args.length === 1 && Object.hasOwn(NET_LISTINGS, args[0]!)),
  // Without a granting, removing or saving switch icacls only prints the ACL.
  icacls: (args) => args.every((arg) => !arg.startsWith("/") || /^\/(?:t|c|l|q|findsid|verify)$/.test(arg)),
  // Every cipher switch that writes starts with a slash; bare paths report state.
  cipher: (args) => args.every((arg) => !arg.startsWith("/")),
  certutil: (args) => {
    const switches = args.filter((arg) => /^[-/]/.test(arg));
    return switches.length === 1 && /^[-/](?:hashfile|dump|store)$/.test(switches[0]!);
  },
  bitsadmin: (args) => /^\/(?:list|info|monitor)$/.test(args[0] ?? ""),
  netsh: (args) =>
    args.includes("show") && !args.some((arg) => /^(?:set|add|delete|reset|import|exec|-f|key=clear)$/.test(arg)),
  // Anything else, including a bare `wsl`, runs or changes a distribution.
  wsl: (args) =>
    /^(?:-l|--list|--status|--version)$/.test(args[0] ?? "") &&
    args.every((arg) => /^(?:-l|-v|-q|-o|--list|--status|--version|--verbose|--quiet|--online|--all|--running)$/.test(arg)),
  wevtutil: (args) => /^(?:qe|query-events|el|enum-logs|gl|get-log|gli|get-log-info|ep|enum-publishers|gp|get-publisher)$/.test(args[0] ?? ""),
  fsutil: (args) => args[0] === "fsinfo" || /^(?:query|diskfree$)/.test(args[1] ?? ""),
  dism: (args) =>
    args.some((arg) => arg.startsWith("/get-")) &&
    args.every((arg) => /^\/(?:online$|english$|get-|format:|image:|[a-z]*name:)/.test(arg)),
};

const VERB_NOUN_RE = /^[a-z]+-[a-z][a-z0-9_]*$/;

/** `-c`, `-Command`, `-enc`, ... as accepted by the PowerShell executables. */
function nestedPowerShell(t: Translation, args: readonly PsArg[]): string[] {
  t.flag("starts a nested PowerShell");
  for (let i = 0; i < args.length; i++) {
    const flag = (args[i]!.p ?? "").toLowerCase();
    if (!flag) continue;
    const rest = args.slice(i + 1).flatMap((arg) => (arg.p ? [`-${arg.p}`] : (arg.v ?? [])));
    if (flag === "ec" || "encodedcommand".startsWith(flag)) {
      t.flag("runs an encoded command");
      return rest[0] ? [Buffer.from(rest[0], "base64").toString("utf16le")] : [];
    }
    if ("command".startsWith(flag)) return [rest.join(" ")];
  }
  return [args.flatMap((arg) => arg.v ?? []).join(" ")];
}

export type PsParse = (source: string) => Promise<PsParseResult | null>;

async function translate(
  result: PsParseResult,
  t: Translation,
  depth: number,
  parse: PsParse,
): Promise<string> {
  for (const flag of result.flags) t.flag(flag);
  let out = "";
  for (const command of result.commands) {
    let segment = "";
    if (!command.expression) {
      if (command.n === null) {
        t.flag("command name is only known at runtime");
      } else {
        // Microsoft module qualification still names the cmdlet; any other path does not.
        const invoked = plainPath(command.n).replace(/^microsoft\.[a-z.]+\\(?=[^\\/]+$)/i, "");
        const base = invoked.toLowerCase().replace(/^.*[\\/]/, "");
        const extension = /\.(exe|com|cmd|bat|ps1)$/.exec(base)?.[1];
        const name = extension ? base.slice(0, -extension.length - 1) : base;
        const hasPath = /[\\/]/.test(invoked);
        const cmdletShaped = extension !== "exe" && extension !== "com" && VERB_NOUN_RE.test(name);
        const isCmdlet = !hasPath && !extension;
        // Outside the parameter binder a colon value is just the next argument.
        const args = command.args.flatMap((arg) => (arg.a ? [{ p: arg.p }, arg.a] : [arg]));
        const constants = args.flatMap((arg) => (arg.p !== undefined ? [`-${arg.p}`] : (arg.v ?? [])));
        const risk = Object.hasOwn(RISKY, name) ? RISKY[name] : undefined;
        if (risk) t.flag(risk);
        if (Object.hasOwn(DANGEROUS_PROGRAMS, name)) t.flag(`${name} changes the system or runs code`);
        const lowered = constants.map((value) => value.toLowerCase());
        if (Object.hasOwn(READ_ONLY_FORMS, name) && !READ_ONLY_FORMS[name]!(lowered)) {
          t.flag(`${name} can change the system`);
        }
        if (name === "powershell" || name === "pwsh") {
          const inner = nestedPowerShell(t, args)[0];
          if (inner) segment = await translateSource(inner, t, depth + 1, parse);
        } else if (name === "cmd") {
          t.flag("runs a cmd.exe command line");
          const inner = constants.filter((value) => !/^\/[a-z]$/i.test(value)).join(" ");
          segment = `sh -c ${quote(inner.replaceAll("\\", "/").replace(/\b(?:del|erase|rd|rmdir)\b/gi, "rm"))}`;
        } else if (name === "invoke-expression") {
          const inner = args.find((arg) => arg.v)?.v?.[0];
          if (inner) segment = await translateSource(inner, t, depth + 1, parse);
        } else if (isCmdlet && Object.hasOwn(TRANSLATED, name)) {
          segment = translateCmdlet(t, name, command);
        } else if (isCmdlet && Object.hasOwn(HARMLESS, name)) {
          segment = "echo";
        } else {
          if (cmdletShaped) t.flag(`${name} is not a cmdlet known to be safe`);
          if (args.some((arg) => arg.d || arg.b)) t.flag(`dynamic argument for ${name}`);
          // Script files keep their path, as `./build.sh` does under Bash.
          const script = hasPath && (extension === "ps1" || extension === "cmd" || extension === "bat");
          const hashed = name === "certutil" && /^[-/](?:hashfile|dump)$/.test(lowered[0] ?? "");
          segment = hashed
            ? `cat ${constants.slice(1, 2).map((value) => t.path(value)).join(" ")}`
            : [
                !script && /^[\w.\-]+$/.test(name) ? name : quotePath(invoked),
                ...constants.map((value) =>
                  /^[\w.:=\-]+$/.test(value) ? value : quotePath(plainPath(value)),
                ),
              ].join(" ");
        }
      }
    }
    for (const redirect of command.redirs) {
      if (redirect.discard) continue;
      if (redirect.t === null) t.flag("redirect target is only known at runtime");
      else segment = `${segment || "echo"} > ${t.path(redirect.t)}`;
    }
    if (!segment) continue;
    out += out ? `${command.pipe ? " | " : " ; "}${segment}` : segment;
  }
  return out;
}

async function translateSource(
  source: string,
  t: Translation,
  depth: number,
  parse: PsParse,
): Promise<string> {
  if (depth > 3) {
    t.flag("commands nested too deeply");
    return "";
  }
  const parsed = await parse(source);
  if (!parsed) {
    t.flag("the PowerShell parser is unavailable");
    return "";
  }
  return translate(parsed, t, depth, parse);
}

/**
 * Parses `command` and returns its analysis without consulting the cache.
 * `parse` is injectable so the judgement can be checked without PowerShell.
 */
export async function analyzePowerShell(
  command: string,
  parse: PsParse = parsePowerShell,
): Promise<ShellAnalysis> {
  const t = new Translation();
  const text = await translateSource(command, t, 0, parse);
  return t.reason === undefined
    ? { text }
    : { text: text ? `${text} ; ${UNVERIFIABLE_MARKER}` : UNVERIFIABLE_MARKER, unverifiable: t.reason };
}

// ---------------------------------------------------------------------------
// Cache shared by the asynchronous entry points and the synchronous checks
// ---------------------------------------------------------------------------

const MAX_CACHED = 256;
const cache = new Map<string, ShellAnalysis>();

const NOT_ANALYZED: ShellAnalysis = {
  text: UNVERIFIABLE_MARKER,
  unverifiable: "the command has not been parsed",
};

/** Must be awaited before the synchronous checks see a PowerShell command. */
export async function prepareShellCommand(command: string): Promise<void> {
  if (shellDialect() === "posix" || !command || cache.has(command)) return;
  const analysis = await analyzePowerShell(command);
  // Do not remember transient parser failures.
  if (analysis.unverifiable === "the PowerShell parser is unavailable") return;
  if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
  cache.set(command, analysis);
}

const SHELL_FIELDS = ["command", "CommandLine", "Command", "cmd"];
const CODE_FIELDS = ["code", "script"];

// The eval kernels' `sh()` helper; only a plain literal first argument is statically known.
const EVAL_SH_RE =
  /(?<![\w.])(?<!def )(?<!function )sh\s*\(\s*(?:(?:"((?:\\.|[^"\\\n])*)"|'((?:\\.|[^'\\\n])*)'|`((?:\\.|[^`\\$])*)`)(?=\s*[,)]))?/g;

function evalShellCalls(code: string): { readonly commands: string[]; readonly dynamic: boolean } {
  const commands: string[] = [];
  let dynamic = false;
  for (const match of code.matchAll(EVAL_SH_RE)) {
    const literal = match[1] ?? match[2] ?? match[3];
    if (literal === undefined) dynamic = true;
    else if (literal) {
      commands.push(literal.replace(/\\(.)/g, (_, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : c)));
    }
  }
  return { commands, dynamic };
}

function codeFieldsOf(input: Readonly<Record<string, unknown>> | undefined): string[] {
  const nested = input?.input as Record<string, unknown> | undefined;
  return [input, typeof nested === "object" && nested !== null ? nested : undefined].flatMap(
    (source) =>
      CODE_FIELDS.map((field) => source?.[field]).filter(
        (value): value is string => typeof value === "string" && value !== "",
      ),
  );
}

/** Every shell command string carried by a tool input, including a nested `input`. */
export function shellCommandsOf(input: Readonly<Record<string, unknown>> | undefined): string[] {
  const nested =
    typeof input?.input === "object" && input.input !== null
      ? (input.input as Record<string, unknown>)
      : undefined;
  const commands = [input, nested].flatMap((source) =>
    SHELL_FIELDS.map((field) => source?.[field]).filter(
      (value): value is string => typeof value === "string" && value !== "",
    ),
  );
  if (shellDialect() === "posix") return commands;
  return [...commands, ...codeFieldsOf(input).flatMap((code) => evalShellCalls(code).commands)];
}

/**
 * Parses whatever `input` would run that is not cached yet. `undefined` means
 * the synchronous checks can run right away (always the case outside Windows).
 */
export function prepareShellInput(
  input: Readonly<Record<string, unknown>> | undefined,
  command?: string,
): Promise<void> | undefined {
  if (shellDialect() === "posix") return undefined;
  const missing = [...shellCommandsOf(input), ...(command ? [command] : [])].filter(
    (text) => !cache.has(text),
  );
  if (missing.length === 0) return undefined;
  return Promise.all(missing.map(prepareShellCommand)).then(() => undefined);
}

/** Why some command in `input` cannot be verified, if any. */
export function unverifiableShellReason(
  input: Readonly<Record<string, unknown>> | undefined,
): string | undefined {
  if (shellDialect() === "posix") return undefined;
  for (const command of shellCommandsOf(input)) {
    const reason = shellAnalysis(command).unverifiable;
    if (reason) return reason;
  }
  return codeFieldsOf(input).some((code) => evalShellCalls(code).dynamic)
    ? "sh() is called with a command built at runtime"
    : undefined;
}

/** The text the permission checks must inspect. Unparsed PowerShell fails closed. */
export function shellAnalysis(command: string): ShellAnalysis {
  if (shellDialect() === "posix" || !command) return { text: command };
  return cache.get(command) ?? NOT_ANALYZED;
}

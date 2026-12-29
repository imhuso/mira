/** Start of a command word: not the tail of `--rm`, `foo-kill` or `x.sh`. */
const START = String.raw`(?:^|[^\w.-])`;
/** Anything up to the end of the same simple command. */
const REST = String.raw`[^;&|\n]*`;
const END = String.raw`(?![\w-])`;

const command = (source: string, flags = ""): RegExp => new RegExp(START + source, flags);

const DANGEROUS_PATTERNS: readonly RegExp[] = [
  // Files and disks
  command(String.raw`rm\s(?:${REST}\s)?(?:-[a-zA-Z]*[rRf][a-zA-Z]*|--recursive|--force)${END}`),
  command(String.raw`find\s${REST}\s-delete${END}`),
  command(String.raw`dd\s(?:${REST}\s)?(?:if|of)=`),
  command(String.raw`mkfs(?:\.\w+)?${END}`),
  command(String.raw`diskutil\s+(?:erase|partition|apfs\s+delete)`, "i"),
  />\s*\/dev\/(?:disk|rdisk|sd|hd|nvme)/,
  command(String.raw`ch(?:mod|own|grp)\s(?:${REST}\s)?(?:-[a-zA-Z]*R[a-zA-Z]*|--recursive)${END}`),
  // Privileges, processes and power
  command(String.raw`(?:sudo|doas)\s`),
  command(String.raw`(?:kill|pkill|killall|kill-port)\s`),
  command(String.raw`(?:shutdown|reboot|halt|poweroff)${END}`),
  // Git history and uncommitted work
  command(
    String.raw`git\s(?:${REST}\s)?push\s(?:${REST}\s)?(?:--force[\w-]*|-[a-zA-Z]*[fd][a-zA-Z]*${END}|--delete|--mirror|["']?[+:]\S)`,
  ),
  command(String.raw`git\s(?:${REST}\s)?reset\s(?:${REST}\s)?--hard${END}`),
  command(String.raw`git\s(?:${REST}\s)?clean\s(?:${REST}\s)?(?:-[a-zA-Z]*f[a-zA-Z]*|--force)${END}`),
  command(String.raw`git\s(?:${REST}\s)?branch\s(?:${REST}\s)?-D${END}`),
  command(String.raw`git\s(?:${REST}\s)?stash\s+(?:drop|clear)${END}`),
  // Scripts fetched or piped straight into an interpreter
  /\|\s*(?:sudo\s+)?(?:env\s+)?(?:\S*\/)?(?:ba|z|da|k|fi)?sh(?![\w-])/,
  /(?:curl|wget)\s[^;&\n]*\|\s*(?:\S*\/)?(?:python|node|perl|ruby|bun|php)[\d.]*(?![\w-])/,
  command(String.raw`(?:(?:ba|z|da|k|fi)?sh|eval|source|\.)\s${REST}(?:\$\(|<\(|${"`"})\s*(?:curl|wget)\s`),
  // Databases
  /\bdrop\s+(?:table|database|schema|view|index|user|role)\b/i,
  /\btruncate\s/i,
  /\bdelete\s+from\b/i,
  // Infrastructure
  command(String.raw`(?:docker|podman)\s(?:${REST}\s)?(?:prune|push)${END}`),
  command(String.raw`(?:kubectl|helm)\s(?:${REST}\s)?(?:delete|uninstall|push)${END}`),
  command(String.raw`(?:terraform|tofu|pulumi)\s(?:${REST}\s)?(?:apply|destroy|up)${END}`),
  // Publishing and merging
  command(String.raw`(?:gem\s+push|twine\s+upload)${END}`),
  command(String.raw`(?:vercel|netlify)\s(?:${REST}\s)?--prod`),
  command(String.raw`(?:run|make|just)\s+release(?:$|[\s:;&|])`),
  command(String.raw`gh\s+release\s+(?:create|delete|edit|upload)${END}`),
  command(String.raw`(?:git|gh|glab)\s(?:${REST}\s)?merge${END}`),
];

/** Also matches the words in file names and search terms, so read-only commands are left out. */
const RELEASE_WORD =
  /(?:^|[\s/;&|(:"'])(?:publish|deploy)(?![\w-]*\.(?:md|txt|ya?ml|json)\b)(?=$|[\s:.;&|)"'-])/;

const READ_ONLY_COMMAND =
  /^(?:(?:cat|head|tail|wc|ls|stat|file|e?grep|rg|cd|pwd)(?!\S)(?!.*\s--pre\b)|git\s+(?:-C\s+\S+\s+)?(?:show|log|diff|blame|status|ls-files)(?!\S))/;

/** Whether every command in the text only reads. Anything it cannot tell counts as no. */
function isReadOnly(text: string): boolean {
  if (text.includes("\\")) return false;
  const unquoted = text.replace(/'[^'\n]*'|"[^"$`\n]*"/g, "_");
  if (/["'`$(){}<>]/.test(unquoted)) return false;
  return unquoted
    .split(/[;&|\n]+/)
    .map((part) => part.trim())
    .filter(Boolean)
    .every((part) => READ_ONLY_COMMAND.test(part));
}

export type ShellConfirmReason = "dangerous" | "multiline";

/**
 * Why a command from a code block should be confirmed before it runs, or `null` when one click is
 * enough.
 *
 * This guards against misclicks; it is not a security boundary. It matches text, so it can be
 * fooled (`x=rm; $x -rf .`), and it prefers one needless question to a missed one. What may really
 * run is decided by the danger floor and the approvals in Core.
 */
export function shellConfirmReason(shellCommand: string): ShellConfirmReason | null {
  const text = shellCommand.trim();
  if (
    DANGEROUS_PATTERNS.some((re) => re.test(text)) ||
    (RELEASE_WORD.test(text) && !isReadOnly(text))
  ) {
    return "dangerous";
  }
  return /[\r\n]/.test(text) ? "multiline" : null;
}

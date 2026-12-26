import {
  Blocks,
  BookOpen,
  Bot,
  Braces,
  Brain,
  CircleDot,
  Clock,
  Code2,
  FileOutput,
  FilePen,
  FilePlus2,
  FileText,
  FileX2,
  Folder,
  FolderSearch,
  GitBranch,
  GitPullRequest,
  Globe,
  History,
  ListTodo,
  MessageCircleQuestion,
  MessageSquare,
  ScrollText,
  Search,
  Send,
  Server,
  SlidersHorizontal,
  StickyNote,
  Terminal,
  Wrench,
} from "lucide-react";
import type { ToolKind } from "../../lib/tool-display.ts";
import type { ToolPresentationIcon } from "../../lib/tool-presentation.ts";

export function toolKindColorVar(kind: ToolKind): string {
  switch (kind) {
    case "bash":
      return "var(--tone-bash)";
    case "edit":
    case "write":
      return "var(--tone-edit)";
    case "delete":
      return "var(--danger)";
    case "read":
      return "var(--tone-read)";
    case "search":
    case "glob":
      return "var(--tone-search)";
    case "web":
      return "var(--tone-web)";
    case "subagent":
      return "var(--tone-agent)";
    case "mcp":
      return "var(--tone-mcp)";
    default:
      return "var(--fg-muted)";
  }
}

export function toolIconColorVar(
  icon: ToolPresentationIcon | undefined,
  kind: ToolKind,
): string {
  switch (icon) {
    case "folder":
    case "rule":
    case "note":
    case "braces":
      return "var(--tone-edit)";
    case "issue":
    case "todo":
    case "command":
      return "var(--tone-bash)";
    case "pr":
      return "var(--tone-mcp)";
    case "git":
      return "var(--tone-rust)";
    case "skill":
    case "memory":
    case "model":
      return "var(--tone-agent)";
    case "docs":
    case "artifact":
    case "report":
    case "code":
      return "var(--tone-read)";
    case "server":
      return "var(--tone-web)";
    case "session":
    case "ask":
      return "var(--brand)";
    case "settings":
    case "history":
    case "clock":
      return "var(--fg-muted)";
    default:
      return toolKindColorVar(kind);
  }
}

export function ToolKindIcon({
  kind,
  icon,
  colored = true,
  className = "size-3.5 shrink-0",
}: {
  readonly kind: ToolKind;
  readonly icon?: ToolPresentationIcon;
  readonly colored?: boolean;
  readonly className?: string;
}) {
  const style = colored ? { color: toolIconColorVar(icon, kind) } : undefined;
  switch (icon) {
    case "folder":
      return <Folder style={style} className={className} strokeWidth={1.5} />;
    case "issue":
      return <CircleDot style={style} className={className} strokeWidth={1.5} />;
    case "pr":
      return <GitPullRequest style={style} className={className} strokeWidth={1.5} />;
    case "git":
      return <GitBranch style={style} className={className} strokeWidth={1.5} />;
    case "skill":
      return <BookOpen style={style} className={className} strokeWidth={1.5} />;
    case "rule":
      return <ScrollText style={style} className={className} strokeWidth={1.5} />;
    case "memory":
      return <Brain style={style} className={className} strokeWidth={1.5} />;
    case "settings":
      return <SlidersHorizontal style={style} className={className} strokeWidth={1.5} />;
    case "docs":
      return <BookOpen style={style} className={className} strokeWidth={1.5} />;
    case "server":
      return <Server style={style} className={className} strokeWidth={1.5} />;
    case "note":
      return <StickyNote style={style} className={className} strokeWidth={1.5} />;
    case "artifact":
      return <FileOutput style={style} className={className} strokeWidth={1.5} />;
    case "history":
      return <History style={style} className={className} strokeWidth={1.5} />;
    case "report":
      return <Send style={style} className={className} strokeWidth={1.5} />;
    case "session":
      return <MessageSquare style={style} className={className} strokeWidth={1.5} />;
    case "todo":
      return <ListTodo style={style} className={className} strokeWidth={1.5} />;
    case "ask":
      return <MessageCircleQuestion style={style} className={className} strokeWidth={1.5} />;
    case "clock":
      return <Clock style={style} className={className} strokeWidth={1.5} />;
    case "model":
      return <SlidersHorizontal style={style} className={className} strokeWidth={1.5} />;
    case "code":
      return <Code2 style={style} className={className} strokeWidth={1.5} />;
    case "braces":
      return <Braces style={style} className={className} strokeWidth={1.5} />;
    case "command":
      return <Terminal style={style} className={className} strokeWidth={1.5} />;
    default:
      break;
  }
  switch (kind) {
    case "read":
      return <FileText style={style} className={className} strokeWidth={1.5} />;
    case "edit":
      return <FilePen style={style} className={className} strokeWidth={1.5} />;
    case "write":
      return <FilePlus2 style={style} className={className} strokeWidth={1.5} />;
    case "delete":
      return <FileX2 style={style} className={className} strokeWidth={1.5} />;
    case "bash":
      return <Terminal style={style} className={className} strokeWidth={1.5} />;
    case "search":
      return <Search style={style} className={className} strokeWidth={1.5} />;
    case "glob":
      return <FolderSearch style={style} className={className} strokeWidth={1.5} />;
    case "web":
      return <Globe style={style} className={className} strokeWidth={1.5} />;
    case "subagent":
      return <Bot style={style} className={className} strokeWidth={1.5} />;
    case "mcp":
      return <Blocks style={style} className={className} strokeWidth={1.5} />;
    default:
      return <Wrench style={style} className={className} strokeWidth={1.5} />;
  }
}

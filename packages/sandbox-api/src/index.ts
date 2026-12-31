/**
 * L2 zero-dependency contract for confining a command with an operating system sandbox.
 *
 * Core picks a provider by the capabilities it declares and never by its id or the platform.
 */

export const SANDBOX_PROVIDER_POINT = "sandbox.provider";

export interface SandboxCapabilities {
  /** Files outside the granted paths can be neither read nor written. */
  readonly fileConfinement: boolean;
  /** No network at all, including loopback, name lookup and local sockets. */
  readonly networkOff: boolean;
  /**
   * Every descendant stays confined, cannot start or signal processes outside the sandbox, and is
   * ended by `terminate` even after it left the process group.
   */
  readonly processConfinement: boolean;
  /** The arguments and environment of other processes of the same user cannot be read. */
  readonly processDetailsHidden: boolean;
}

export interface SandboxWritableDir {
  readonly path: string;
  /** Entries with one of these names stay read-only at any depth, in any letter case. */
  readonly protectedNames?: readonly string[];
}

export interface SandboxRequest {
  /** The program is an absolute path. */
  readonly argv: readonly [string, ...string[]];
  readonly cwd: string;
  readonly writableDirs: readonly SandboxWritableDir[];
  /** Files or directories the command may read and execute, besides the system's own tools. */
  readonly readOnlyPaths: readonly string[];
  /** The complete environment; nothing is added from the calling process. */
  readonly env: Readonly<Record<string, string>>;
}

export interface SandboxCommand {
  readonly argv: readonly [string, ...string[]];
  readonly env: Readonly<Record<string, string>>;
  /** Ends every process of this command. Rejects when some are still running. */
  terminate(): Promise<void>;
}

export interface SandboxProvider {
  readonly id: string;
  /** What this provider can enforce on the current host. */
  readonly capabilities: SandboxCapabilities;
  /** Rejects when a path cannot be expressed safely. */
  prepare(request: SandboxRequest): Promise<SandboxCommand>;
}

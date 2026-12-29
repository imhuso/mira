import type { RuntimeProviderAuthFailure } from "@mira/runtime-api";

export interface ProviderAuthRecovery extends RuntimeProviderAuthFailure {
  readonly runtimeId?: string;
}

/** Reads what the user can do about a failed account sign-in / sign-out from an RPC error. */
export function readProviderAuthRecovery(err: unknown): ProviderAuthRecovery | undefined {
  const data = (err as { data?: { code?: unknown } } | null | undefined)?.data;
  return data?.code === "MODEL_PROVIDER_AUTH_FAILED"
    ? (data as unknown as ProviderAuthRecovery)
    : undefined;
}

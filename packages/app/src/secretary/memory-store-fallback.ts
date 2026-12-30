import type {
  SecretaryAuditRecord,
  SecretaryDispatchRecord,
  SecretaryGrantRecord,
  SecretaryNoteRecord,
  SecretaryProposalRecord,
  SecretaryStore,
  StoredSecretaryDispatchStatus,
  StoredSecretaryProposalStatus,
} from "@mira/store-api";

export class InMemorySecretaryStore implements SecretaryStore {
  private readonly proposals = new Map<string, SecretaryProposalRecord>();
  private readonly dispatches = new Map<string, SecretaryDispatchRecord>();
  private readonly grants = new Map<string, SecretaryGrantRecord>();
  private readonly notes = new Map<string, SecretaryNoteRecord>();
  private readonly audits: SecretaryAuditRecord[] = [];

  async insertProposal(record: SecretaryProposalRecord): Promise<void> {
    this.proposals.set(record.id, record);
  }

  async getProposal(id: string): Promise<SecretaryProposalRecord | undefined> {
    return this.proposals.get(id);
  }

  async listProposals(query?: {
    readonly secretaryId?: string;
    readonly status?: StoredSecretaryProposalStatus;
    readonly limit?: number;
  }): Promise<readonly SecretaryProposalRecord[]> {
    const limit = Math.max(1, Math.min(500, Math.floor(query?.limit ?? 100)));
    return [...this.proposals.values()]
      .filter((p) => {
        if (query?.secretaryId && p.secretaryId !== query.secretaryId) return false;
        if (query?.status && p.status !== query.status) return false;
        return true;
      })
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
  }

  async getProposalByDedupeKey(
    dedupeKey: string,
  ): Promise<SecretaryProposalRecord | undefined> {
    if (!dedupeKey) return undefined;
    for (const p of this.proposals.values()) {
      if (p.externalDedupeKey === dedupeKey) return p;
    }
    return undefined;
  }

  async countProposalsBySubmitter(
    submitterKey: string,
    options?: {
      readonly status?: StoredSecretaryProposalStatus;
      readonly sinceCreatedAt?: number;
    },
  ): Promise<number> {
    if (!submitterKey) return 0;
    let count = 0;
    for (const p of this.proposals.values()) {
      if (p.externalSubmitterKey !== submitterKey) continue;
      if (options?.status && p.status !== options.status) continue;
      if (options?.sinceCreatedAt !== undefined && p.createdAt < options.sinceCreatedAt) {
        continue;
      }
      count += 1;
    }
    return count;
  }

  async getProposalByResultSessionId(
    sessionId: string,
  ): Promise<SecretaryProposalRecord | undefined> {
    if (!sessionId) return undefined;
    const matches = [...this.proposals.values()]
      .filter((p) => p.result && p.result.sessionId === sessionId)
      .sort((a, b) => b.createdAt - a.createdAt);
    return matches[0];
  }

  async transitionProposalStatus(
    id: string,
    expectedStatus: StoredSecretaryProposalStatus,
    nextStatus: StoredSecretaryProposalStatus,
    patch?: {
      readonly decidedAt?: number;
      readonly result?: Readonly<Record<string, unknown>>;
    },
  ): Promise<boolean> {
    const cur = this.proposals.get(id);
    if (!cur || cur.status !== expectedStatus) {
      return false;
    }
    this.proposals.set(id, {
      ...cur,
      status: nextStatus,
      ...(patch?.decidedAt !== undefined
        ? { decidedAt: patch.decidedAt }
        : cur.decidedAt !== undefined
          ? { decidedAt: cur.decidedAt }
          : {}),
      ...(patch?.result !== undefined
        ? { result: patch.result }
        : cur.result !== undefined
          ? { result: cur.result }
          : {}),
    });
    return true;
  }

  async upsertDispatch(record: SecretaryDispatchRecord): Promise<void> {
    this.dispatches.set(record.sessionId, record);
  }

  async getDispatch(sessionId: string): Promise<SecretaryDispatchRecord | undefined> {
    return this.dispatches.get(sessionId);
  }

  async deleteDispatch(sessionId: string): Promise<boolean> {
    return this.dispatches.delete(sessionId);
  }

  async listDispatches(query?: {
    readonly secretaryId?: string;
    readonly status?: StoredSecretaryDispatchStatus;
    readonly limit?: number;
  }): Promise<readonly SecretaryDispatchRecord[]> {
    const limit = Math.max(1, Math.min(500, Math.floor(query?.limit ?? 100)));
    return [...this.dispatches.values()]
      .filter((d) => {
        if (query?.secretaryId && d.secretaryId !== query.secretaryId) return false;
        if (query?.status && d.status !== query.status) return false;
        return true;
      })
      .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
      .slice(0, limit);
  }

  async upsertGrant(record: SecretaryGrantRecord): Promise<void> {
    this.grants.set(record.sessionId, record);
  }

  async getGrant(sessionId: string): Promise<SecretaryGrantRecord | undefined> {
    return this.grants.get(sessionId);
  }

  async listGrants(secretaryId?: string): Promise<readonly SecretaryGrantRecord[]> {
    return [...this.grants.values()]
      .filter((g) => !secretaryId || g.secretaryId === secretaryId)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  async deleteGrant(sessionId: string): Promise<boolean> {
    return this.grants.delete(sessionId);
  }

  async upsertNote(record: SecretaryNoteRecord): Promise<void> {
    this.notes.set(record.id, record);
  }

  async listNotes(secretaryId: string): Promise<readonly SecretaryNoteRecord[]> {
    return [...this.notes.values()]
      .filter((n) => n.secretaryId === secretaryId)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  async deleteNote(id: string): Promise<boolean> {
    return this.notes.delete(id);
  }

  async insertAudit(record: SecretaryAuditRecord): Promise<void> {
    this.audits.push(record);
  }

  async listAudit(query?: {
    readonly secretaryId?: string;
    readonly since?: number;
    readonly limit?: number;
  }): Promise<readonly SecretaryAuditRecord[]> {
    const limit = Math.max(1, Math.min(500, Math.floor(query?.limit ?? 100)));
    return this.audits
      .filter((a) => {
        if (query?.secretaryId && a.secretaryId !== query.secretaryId) return false;
        if (query?.since !== undefined && a.createdAt < query.since) return false;
        return true;
      })
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
  }
}

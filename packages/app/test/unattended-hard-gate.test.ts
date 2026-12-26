import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Kernel } from "@mira/kernel";
import type {
  UnattendedLedgerEntry,
  UnattendedLedgerQuery,
  UnattendedStateRecord,
  UnattendedStore,
} from "@mira/store-api";
import {
  SESSION_DELIVERY_CHANGED_TOPIC,
  SESSION_EVENT_TOPIC,
  SESSION_UPDATED_TOPIC,
  SessionService,
  type SessionSummary,
} from "../src/session-service.js";
import { matchHardGate } from "../src/tool-permissions.js";
import {
  formatBlockerRecoveryLines,
  HARD_GATE_OPTION_ALLOW_ONCE,
  redactHardGateText,
  UNATTENDED_LEDGER_UPDATED_TOPIC,
  UnattendedService,
} from "../src/unattended-service.js";

function createMemoryUnattendedStore(): UnattendedStore {
  const states = new Map<string, UnattendedStateRecord>();
  const ledger = new Map<string, UnattendedLedgerEntry>();
  return {
    async upsertState(record) {
      states.set(record.scope, record);
    },
    async getState(scope) {
      return states.get(scope);
    },
    async listStates() {
      return [...states.values()];
    },
    async deleteState(scope) {
      return states.delete(scope);
    },
    async insertLedger(entry) {
      ledger.set(entry.id, entry);
      return entry;
    },
    async updateLedgerOccurrences(id, occurrences, patch) {
      const existing = ledger.get(id);
      if (!existing) return false;
      ledger.set(id, {
        ...existing,
        occurrences,
        ...(patch?.summary !== undefined ? { summary: patch.summary } : {}),
        ...(patch?.detail !== undefined ? { detail: patch.detail } : {}),
        ...(patch?.question !== undefined ? { question: patch.question } : {}),
        ...(patch?.scene !== undefined ? { scene: patch.scene } : {}),
        ...(patch?.inputFingerprint !== undefined
          ? { inputFingerprint: patch.inputFingerprint }
          : {}),
      });
      return true;
    },
    async getLedger(id) {
      return ledger.get(id);
    },
    async listLedger(query?: UnattendedLedgerQuery) {
      return [...ledger.values()]
        .filter((e) => {
          if (query?.repoRoot && e.repoRoot !== query.repoRoot) return false;
          if (query?.sessionId && e.sessionId !== query.sessionId) return false;
          if (query?.batchId && e.batchId !== query.batchId) return false;
          if (query?.kind && e.kind !== query.kind) return false;
          if (!query?.includeResolved && e.resolved) return false;
          return true;
        })
        .sort((a, b) => a.createdAt - b.createdAt);
    },
    async resolveLedger(id, note, resolvedAt, choice) {
      const existing = ledger.get(id);
      if (!existing || existing.resolved) return false;
      ledger.set(id, {
        ...existing,
        resolved: true,
        ...(choice ? { resolvedChoice: choice } : {}),
        ...(note ? { resolvedNote: note } : {}),
        resolvedAt: resolvedAt ?? Date.now(),
      });
      return true;
    },
    async clearLedgerForRepo(repoRoot) {
      let count = 0;
      for (const [id, item] of ledger) {
        if (item.repoRoot === repoRoot) {
          ledger.delete(id);
          count++;
        }
      }
      return count;
    },
  };
}

function createHarness() {
  const kernel = new Kernel();
  const unattendedStore = createMemoryUnattendedStore();
  kernel.services.register("store", { unattended: unattendedStore });

  const session: SessionSummary = {
    id: "s-102",
    runtimeId: "pi",
    cwd: "/tmp/mira-test-102",
    status: "running",
    createdAt: 1000,
    permissionMode: "auto",
    permissionSource: "settings",
  };
  const respond = vi.fn(async () => undefined);
  const send = vi.fn(async () => undefined);
  const setSessionOutcome = vi.fn();
  const sessions = {
    getSession: (id: string) => (id === session.id ? session : undefined),
    listSessions: () => [session],
    listPendingApprovals: () => [],
    isSteering: () => false,
    getAllowedWriteRoots: () => [],
    respond,
    send,
    setSessionOutcome,
  } as unknown as SessionService;

  const service = new UnattendedService(kernel, sessions, { now: () => 2000 });
  return { kernel, unattendedStore, sessions, session, service, respond, send };
}

describe("unattended blocker dedup, atomic numbering, idempotency, circuit breaker, and incident kind", () => {
  it("deduplicates concurrent approval.request with same approvalId and assigns atomic sequential B-codes", async () => {
    const { kernel, service, respond } = createHarness();
    await service.set({ scope: "all", on: true });

    // Fire the exact same approvalId twice concurrently
    const payload = {
      sessionId: "s-102",
      event: {
        type: "approval.request" as const,
        id: "appr-dup-1",
        action: "bash",
        detail: { toolName: "bash", input: { command: "cat ~/.mira/config.yml" } },
      },
    };
    kernel.events.emit(SESSION_EVENT_TOPIC, payload);
    kernel.events.emit(SESSION_EVENT_TOPIC, payload);
    await new Promise((r) => setTimeout(r, 30));

    const blockers = await service.listBlockers({ sessionId: "s-102" });
    expect(blockers).toHaveLength(1);
    expect(blockers[0]!.code).toBe("B1");
    expect(respond).toHaveBeenCalledTimes(1);

    // Concurrent distinct blockers must get distinct sequential codes (B2, B3)
    const [b2, b3] = await Promise.all([
      service.logEntry({
        sessionId: "s-102",
        kind: "blocker",
        topic: "hard-gate:publish-release-deploy",
        scene: '{"command":"npm publish"}',
        point: "硬闸：bash",
        question: "是否放行？",
        source: "system",
      }),
      service.logEntry({
        sessionId: "s-102",
        kind: "blocker",
        topic: "hard-gate:outside-delete",
        scene: '{"command":"rm -rf /etc/foo"}',
        point: "硬闸：bash",
        question: "是否放行？",
        source: "system",
      }),
    ]);
    expect([b2.code, b3.code].sort()).toEqual(["B2", "B3"]);
  });

  it("deduplicates unresolved blockers with the same session + topic + scene and increments occurrences", async () => {
    const { service } = createHarness();
    const first = await service.logEntry({
      sessionId: "s-102",
      kind: "blocker",
      topic: "hard-gate:secret-read",
      scene: '{"command":"cat ~/.mira/config.yml"}',
      point: "硬闸：bash",
      question: "是否放行「bash」？",
      source: "system",
    });
    const second = await service.logEntry({
      sessionId: "s-102",
      kind: "blocker",
      topic: "hard-gate:secret-read",
      scene: '{"command":"cat ~/.mira/config.yml"}',
      point: "硬闸：bash",
      question: "是否放行「bash」？",
      source: "system",
    });

    expect(second.id).toBe(first.id);
    expect(second.code).toBe("B1");
    expect(second.occurrences).toBe(2);

    const open = await service.listBlockers({ sessionId: "s-102" });
    expect(open).toHaveLength(1);
    expect(open[0]!.occurrences).toBe(2);
  });

  it("trips circuit breaker when model retries same hard-gate category with varied commands", async () => {
    const { kernel, service, respond } = createHarness();
    await service.set({ scope: "all", on: true });

    for (let i = 1; i <= 5; i++) {
      kernel.events.emit(SESSION_EVENT_TOPIC, {
        sessionId: "s-102",
        event: {
          type: "approval.request" as const,
          id: `appr-retry-${i}`,
          action: "bash",
          detail: {
            toolName: "bash",
            input: { command: `cat ~/.mira/config.yml # attempt ${i}` },
          },
        },
      });
      await new Promise((r) => setTimeout(r, 15));
    }

    const blockers = await service.listBlockers({ sessionId: "s-102" });
    // Same-session + same-topic hits fold into a single open blocker with occurrences=5;
    // attempts 4 and 5 also escalate the deny message to circuit-breaker wording.
    expect(blockers).toHaveLength(1);
    expect(blockers[0]!.occurrences).toBe(5);
    expect(respond).toHaveBeenCalledTimes(5);
    const lastCall = respond.mock.calls.at(-1) as unknown[] | undefined;
    expect(JSON.stringify(lastCall)).toContain("熔断");
  });

  it("logs stall events as kind='incident' and excludes them from pending blockers and briefing decisions", async () => {
    const { kernel, service, session } = createHarness();
    await service.set({ scope: "all", on: true });

    // Trigger stall: 3 turns with no tool calls (default stallNoToolTurns = 3)
    for (let turn = 0; turn < 3; turn++) {
      kernel.events.emit(SESSION_UPDATED_TOPIC, { ...session, status: "running" });
      kernel.events.emit(SESSION_UPDATED_TOPIC, { ...session, status: "idle" });
      await new Promise((r) => setTimeout(r, 15));
    }

    const incidents = await service.listLedger({
      sessionId: "s-102",
      kind: "incident",
      includeResolved: true,
    });
    expect(incidents.length).toBeGreaterThanOrEqual(1);
    expect(incidents[0]!.summary).toContain("判定停滞");
    expect(incidents[0]!.resolved).toBe(true);
    expect(incidents[0]!.code).toBeUndefined();

    // Must NOT appear in open blockers or morning briefing pending/decisions
    const openBlockers = await service.listBlockers({ sessionId: "s-102" });
    expect(openBlockers).toHaveLength(0);

    const briefing = await service.getBriefing();
    expect(briefing.pending).toHaveLength(0);
    expect(briefing.decisions).toHaveLength(0);
    expect(briefing.incidents.length).toBeGreaterThanOrEqual(1);
    expect(briefing.incidents[0]!.summary).toContain("判定停滞");

    const report = await service.generateReport({ sessionId: "s-102" });
    expect(report.incidents?.length).toBeGreaterThanOrEqual(1);
    expect(report.markdown).toContain("失败运行 / 故障");
  });

  it("shares circuit breaker counter across subagent and main session and persists occurrences without updateLedgerOccurrences", async () => {
    const kernel = new Kernel();
    const fullStore = createMemoryUnattendedStore();
    // Simulate a store that does NOT implement optional updateLedgerOccurrences
    const storeWithoutBump: UnattendedStore = {
      upsertState: fullStore.upsertState,
      getState: fullStore.getState,
      listStates: fullStore.listStates,
      deleteState: fullStore.deleteState,
      insertLedger: fullStore.insertLedger,
      getLedger: fullStore.getLedger,
      listLedger: fullStore.listLedger,
      resolveLedger: fullStore.resolveLedger,
      clearLedgerForRepo: fullStore.clearLedgerForRepo,
    };
    kernel.services.register("store", { unattended: storeWithoutBump });

    const mainSession: SessionSummary = {
      id: "s-main",
      runtimeId: "pi",
      cwd: "/tmp/mira-test-102-sub",
      status: "running",
      createdAt: 1000,
      permissionMode: "auto",
      permissionSource: "settings",
    };
    const childSession: SessionSummary = {
      ...mainSession,
      id: "s-child",
      parentSessionId: "s-main",
    };
    const respond = vi.fn(async () => undefined);
    const sessions = {
      getSession: (id: string) =>
        id === "s-main" ? mainSession : id === "s-child" ? childSession : undefined,
      listSessions: () => [mainSession, childSession],
      listPendingApprovals: () => [],
      isSteering: () => false,
      getAllowedWriteRoots: () => [],
      respond,
      send: vi.fn(async () => undefined),
      setSessionOutcome: vi.fn(),
    } as unknown as SessionService;

    const service = new UnattendedService(kernel, sessions, { now: () => 2000 });
    await service.set({ scope: "all", on: true });

    // 2 hits from main + 2 hits from child = 4 hits -> 4th must trip circuit breaker on main session
    const callers = ["s-main", "s-child", "s-main", "s-child"];
    for (let i = 0; i < callers.length; i++) {
      kernel.events.emit(SESSION_EVENT_TOPIC, {
        sessionId: callers[i]!,
        event: {
          type: "approval.request" as const,
          id: `appr-shared-${i}`,
          action: "bash",
          detail: {
            toolName: "bash",
            input: { command: `cat ~/.mira/config.yml # shared ${i}` },
          },
        },
      });
      await new Promise((r) => setTimeout(r, 15));
    }

    const lastCall = respond.mock.calls.at(-1) as unknown[] | undefined;
    expect(JSON.stringify(lastCall)).toContain("熔断");
    const blockers = await service.listBlockers({ sessionId: "s-main" });
    expect(blockers).toHaveLength(1);
    expect(blockers[0]!.occurrences).toBe(4);
  });
});

describe("adversarial bypass guards (heredoc, deploy, credentials, var expansion)", () => {
  const cwd = "/tmp/mira-workspace-test";

  it("blocks interpreter heredocs, unclosed heredocs, comment/arithmetic << tricks, while allowing closed data heredocs", () => {
    expect(
      matchHardGate({ toolName: "bash", input: { command: "sh <<EOF\nrm -rf /\nEOF" }, cwd }).gated,
    ).toBe(true);
    expect(
      matchHardGate({ toolName: "bash", input: { command: "bash <<'EOF'\nnpm publish\nEOF" }, cwd }).gated,
    ).toBe(true);
    expect(
      matchHardGate({ toolName: "bash", input: { command: "python3 <<EOF\ncat ~/.mira/config.yml\nEOF" }, cwd }).gated,
    ).toBe(true);
    // Unclosed heredoc must keep body and block
    expect(
      matchHardGate({ toolName: "bash", input: { command: "cat <<EOF\nnpm publish" }, cwd }).gated,
    ).toBe(true);
    // Comment with << must NOT swallow subsequent lines
    expect(
      matchHardGate({ toolName: "bash", input: { command: "# <<EOF\nnpm publish" }, cwd }).gated,
    ).toBe(true);
    // Arithmetic shift $((1 << 4)) must NOT swallow subsequent lines
    expect(
      matchHardGate({ toolName: "bash", input: { command: "echo $((1 << 4))\nnpm publish" }, cwd }).gated,
    ).toBe(true);
    // Full-word quoted delimiter <<E'O'F properly closes data heredoc
    expect(
      matchHardGate({ toolName: "bash", input: { command: "cat <<E'O'F\nnpm publish\nEOF" }, cwd }).gated,
    ).toBe(false);
  });

  it("blocks wrapped deploy scripts, sh -c, find -exec, xargs, and non-leading check/status args", () => {
    const blockedCmds = [
      "./deploy-frontend.sh",
      "nohup ./deploy-frontend.sh",
      "time ./deploy-frontend.sh",
      "timeout 30 ./deploy-frontend.sh",
      "sudo ./deploy-frontend.sh",
      "echo prod | xargs ./deploy-frontend.sh",
      'sh -c "./deploy-frontend.sh"',
      'bash -c "cat ~/.mira/config.yml"',
      "./deploy-frontend.sh prod status",
      "./deploy-frontend.sh --env prod check",
      "find . -name '*.sh' -exec ./deploy-frontend.sh {} +",
      "find . -exec rm -rf /etc/foo {} \\;",
    ];
    for (const command of blockedCmds) {
      expect(matchHardGate({ toolName: "bash", input: { command }, cwd }).gated, command).toBe(true);
    }
    // Immediate helper subcommand is allowed
    expect(
      matchHardGate({ toolName: "bash", input: { command: "scripts/deploy-tasks.sh mark 123" }, cwd }).gated,
    ).toBe(false);
  });

  it("normalizes credential paths against cwd and blocks traversal/slash/home-cwd tricks", () => {
    const user = path.basename(os.homedir());
    const blocked = [
      { command: `cat ~/../${user}/.mira/pi/auth.json`, cwd },
      { command: "cat ~//.mira/config.yml", cwd },
      { command: "cat ~/./.mira/config.yml", cwd },
      { command: "cat .mira/config.yml", cwd: os.homedir() },
    ];
    for (const item of blocked) {
      expect(matchHardGate({ toolName: "bash", input: { command: item.command }, cwd: item.cwd }).gated, item.command).toBe(true);
    }
    // Project-local .mira/config.yml outside home is allowed
    expect(
      matchHardGate({ toolName: "bash", input: { command: "cat .mira/config.yml" }, cwd }).gated,
    ).toBe(false);
  });

  it("rejects prefix-assignment spoofing, control-flow/subshell/append/cd variable tricks, and unpopulated PWD", () => {
    const blockedCmds = [
      "HOME=/tmp/x rm -rf $HOME",
      'W=/tmp/safe; if true; then W=/etc; fi; rm -rf "$W/foo"',
      'W=/tmp/safe; (W=/etc); rm -rf "$W/foo"',
      'W=/tmp/safe; W+=/../../etc; rm -rf "$W/foo"',
      'W=/tmp/safe; cd /etc; rm -rf "$W/foo"',
      'rm -rf "$PWD/dist"',
    ];
    for (const command of blockedCmds) {
      expect(matchHardGate({ toolName: "bash", input: { command }, cwd }).gated, command).toBe(true);
    }
  });
});

function waitForLedgerUpdate(
  kernel: {
    readonly events: {
      on<T>(topic: string, handler: (payload: T) => void): () => void;
    };
  },
  predicate?: (payload: { readonly action?: string }) => boolean,
): Promise<void> {
  return new Promise<void>((resolve) => {
    const off = kernel.events.on<{ readonly action?: string }>(
      UNATTENDED_LEDGER_UPDATED_TOPIC,
      (payload) => {
        if (!predicate || predicate(payload)) {
          off();
          resolve();
        }
      },
    );
  });
}

describe("hard-gate redaction, local DB allowlist, fold updates, Chinese reasons, and delivery auto-close", () => {
  const cwd = "/tmp/mira-test-721";

  it("does not classify localhost, 127.0.0.1, or Unix socket DB mutations as remote-db-mutation", () => {
    const localCmds = [
      'usql "mysql://root:root@localhost:3306/mysql" -c "DROP DATABASE IF EXISTS `demo_sys_qa_dryrun_42`"',
      'psql "postgresql://admin:s3cr3t@127.0.0.1:5432/dev_db" -c "DROP TABLE users"',
      'mysql -u root -h localhost -e "TRUNCATE TABLE logs"',
      'mysql -u root -hlocalhost -e "TRUNCATE TABLE logs"',
      'mysql -u root --host=127.0.0.1 -e "DROP TABLE tmp_items"',
      'psql -h127.0.0.1 -p5432 -c "DROP TABLE tmp_items"',
      'psql -h localhost -p 5432 -c "DROP TABLE tmp_items"',
      'psql postgres://[::1]/db -c "DROP TABLE users"',
      'mysql --protocol socket -S /tmp/mysql.sock -e "DROP TABLE users"',
      'mysql -u root -S /tmp/mysql.sock -e "DROP DATABASE dryrun_db"',
      'mysql --socket=/var/run/mysqld/mysqld.sock -e "DROP TABLE old_cache"',
      'psql -h /var/run/postgresql -c "DROP TABLE temp_records"',
      'usql "mysql://root:pass@unix(/tmp/mysql.sock)/test" -c "DROP TABLE foo"',
      'psql "postgresql:///local_db" -c "DROP TABLE foo"',
      'DATABASE_URL="postgres://user:pass@localhost:5432/dev" prisma migrate deploy',
    ];
    for (const command of localCmds) {
      expect(
        matchHardGate({ toolName: "bash", input: { command }, cwd }).gated,
        command,
      ).toBe(false);
    }

    const remoteCmds = [
      'usql "mysql://root:secret@db.prod.example.com:3306/app" -c "DROP TABLE users"',
      'mysql -h 10.0.1.5 -u root -e "DROP DATABASE app"',
      'mysql -hlocalhost.evil.com -e "DROP TABLE users"',
      'mysql -h127.0.0.1.nip.io -e "DROP TABLE users"',
      'mysql -hprod-host -e "DROP TABLE users"',
      'psql -hprod-host -p5432 -c "DROP TABLE users"',
      'psql postgres://LOCALHOST.evil.com/db -c "DROP TABLE users"',
      'psql postgres://localhost./db -c "DROP TABLE users"',
      'psql -p 5432 -c "DROP TABLE users"',
      'mysql -e "DROP TABLE users; -- localhost"',
      'mysql "mysql://root:p/ss@prod-host:3306/app" -e "DROP TABLE users"',
      'mysql "mysql://root:p@ss@prod-host:3306/app" -e "DROP TABLE users"',
      "NODE_ENV=production prisma migrate deploy",
    ];
    for (const command of remoteCmds) {
      const m = matchHardGate({ toolName: "bash", input: { command }, cwd });
      expect(m.gated, command).toBe(true);
      expect(m.category, command).toBe("remote-db-mutation");
      expect(m.reason, command).toMatch(/非本地数据库/);
    }
  });

  it("uses Chinese hard-gate reasons without internal ADR codes", () => {
    const cases: readonly { command: string; category: string }[] = [
      { command: "git push --force origin main", category: "protected-branch" },
      { command: "npm publish", category: "publish-release-deploy" },
      { command: "cat ~/.mira/config.yml", category: "secret-read" },
      { command: "psql postgres://admin@db.example.com/app -c 'DROP TABLE t'", category: "remote-db-mutation" },
      { command: "rm -rf /etc/demo", category: "outside-delete" },
    ];
    for (const c of cases) {
      const m = matchHardGate({ toolName: "bash", input: { command: c.command }, cwd });
      expect(m.gated).toBe(true);
      expect(m.category).toBe(c.category);
      expect(m.reason).toBeTruthy();
      expect(m.reason).toMatch(/[\u4e00-\u9fff]/);
      expect(m.reason).not.toContain("ADR-");
    }
  });

  it("redacts URL credentials, Bearer tokens, password=, *_KEY=, and *_TOKEN= in both question and scene", async () => {
    const { kernel, service } = createHarness();
    await service.set({ scope: "all", on: true });

    const sensitiveCmd =
      'API_KEY=my_api_key_999 GH_TOKEN=gh_tok_secret password=superpass curl -H "Authorization: Bearer eyJhbGciOi.secret.token" "mysql://root:rootpass@db.prod.example.com:3306/app" && psql "postgres://admin:pgpass@db.prod.example.com/app" -c "DROP TABLE users"';

    const recorded = waitForLedgerUpdate(kernel, (p) => p.action === "added");
    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: "s-102",
      event: {
        type: "approval.request",
        id: "req-redact-1",
        action: "bash",
        detail: {
          toolName: "bash",
          input: { command: sensitiveCmd },
        },
      },
    });
    await recorded;

    const blockers = await service.listBlockers({ includeResolved: false });
    expect(blockers).toHaveLength(1);
    const b = blockers[0]!;
    for (const field of [b.question ?? "", b.scene ?? "", b.summary]) {
      expect(field).not.toContain("rootpass");
      expect(field).not.toContain("pgpass");
      expect(field).not.toContain("my_api_key_999");
      expect(field).not.toContain("gh_tok_secret");
      expect(field).not.toContain("superpass");
      expect(field).not.toContain("eyJhbGciOi.secret.token");
    }
    expect(b.question).toContain("[REDACTED]");
    expect(b.question).toContain("禁止对非本地数据库或无法确认主机的数据库执行迁移或破坏性 SQL");
    expect(b.scene).toContain("[REDACTED]");
    expect(b.scene).toContain("API_KEY=[REDACTED]");
    expect(b.scene).toContain("GH_TOKEN=[REDACTED]");
    expect(b.scene).toContain("password=[REDACTED]");
    expect(b.scene).toContain("Bearer [REDACTED]");
    expect(b.scene).toContain("mysql://[REDACTED]@db.prod.example.com:3306/app");
  });

  it("redacts mysql -p, PGPASSWORD/MYSQL_PWD, redis -a, URL passwords with / or @, and short JSON passwords", () => {
    // mysql -pMySecret and -p MySecret (while psql -p5432 keeps port intact)
    const mysqlAttached = redactHardGateText('mysql -u root -pMySecret -h prod-host -e "DROP TABLE users"');
    expect(mysqlAttached).not.toContain("MySecret");
    expect(mysqlAttached).toContain("-p[REDACTED]");

    const mysqlSpaced = redactHardGateText('mysql -u root -p MySecret -h prod-host -e "DROP TABLE users"');
    expect(mysqlSpaced).not.toContain("MySecret");
    expect(mysqlSpaced).toContain("-p [REDACTED]");

    const psqlPort = redactHardGateText('psql -h prod-host -p 5432 -c "DROP TABLE users"');
    expect(psqlPort).toContain("-p 5432");
    const psqlAttachedPort = redactHardGateText('psql -hprod-host -p5432 -c "DROP TABLE users"');
    expect(psqlAttachedPort).toContain("-p5432");

    // PGPASSWORD=, MYSQL_PWD=, redis-cli -a
    const envCmd = redactHardGateText('PGPASSWORD=pg_secret MYSQL_PWD=my_secret redis-cli -a redis_pass FLUSHALL');
    expect(envCmd).not.toContain("pg_secret");
    expect(envCmd).not.toContain("my_secret");
    expect(envCmd).not.toContain("redis_pass");
    expect(envCmd).toContain("PGPASSWORD=[REDACTED]");
    expect(envCmd).toContain("MYSQL_PWD=[REDACTED]");
    expect(envCmd).toContain("-a [REDACTED]");

    // URL credentials containing '/' or '@' in password
    const slashUrl = redactHardGateText('mysql "mysql://root:p/ss@prod-host:3306/app"');
    expect(slashUrl).not.toContain("p/ss");
    expect(slashUrl).toContain("mysql://[REDACTED]@prod-host:3306/app");

    const atUrl = redactHardGateText('mysql "mysql://root:p@ss@prod-host:3306/app"');
    expect(atUrl).not.toContain("p@ss");
    expect(atUrl).toContain("mysql://[REDACTED]@prod-host:3306/app");

    // URL passwords containing &, ;, |, ?, #, and backtick (`)
    for (const [label, secret] of [
      ["amp", "p&ss"],
      ["semi", "p;ss"],
      ["pipe", "p|ss"],
      ["qmark", "p?ss"],
      ["hash", "p#ss"],
      ["backtick", "p`ss"],
    ] as const) {
      const redacted = redactHardGateText(
        `psql "postgres://root:${secret}@prod-host/db?sslmode=require"`,
      );
      expect(redacted, label).not.toContain(secret);
      expect(redacted, label).toBe(
        'psql "postgres://[REDACTED]@prod-host/db?sslmode=require"',
      );
      // Idempotent on second pass
      expect(redactHardGateText(redacted), `${label}-idempotent`).toBe(redacted);
    }

    const spaced = redactHardGateText("mysql://a:x@h1/db redis://:y@h2:6379");
    expect(spaced).toBe("mysql://[REDACTED]@h1/db redis://[REDACTED]@h2:6379");

    // Quoted JSON values of any length (including short values, opposite quotes, and escaped nested JSON)
    const shortJson = redactHardGateText('{"password":"short","user":"alice"}');
    expect(shortJson).not.toContain("short");
    expect(shortJson).toBe('{"password":"[REDACTED]","user":"alice"}');

    const singleInDoubleJson = redactHardGateText('{"password":"p\'ass","user":"alice"}');
    expect(singleInDoubleJson).not.toContain("p'ass");
    expect(singleInDoubleJson).toBe('{"password":"[REDACTED]","user":"alice"}');
    expect(redactHardGateText(singleInDoubleJson)).toBe(singleInDoubleJson);

    const doubleInSingleJson = redactHardGateText("{'password':'a\"b','user':'alice'}");
    expect(doubleInSingleJson).not.toContain('a"b');
    expect(doubleInSingleJson).toBe("{'password':'[REDACTED]','user':'alice'}");
    expect(redactHardGateText(doubleInSingleJson)).toBe(doubleInSingleJson);

    const escapedJson = redactHardGateText('{"command":"curl -d \'{\\"password\\":\\"abc\\"}\'"}');
    expect(escapedJson).not.toContain("abc");
    expect(escapedJson).toBe('{"command":"curl -d \'{\\"password\\":\\"[REDACTED]\\"}\'"}');
    expect(redactHardGateText(escapedJson)).toBe(escapedJson);
  });

  // Won't fix: raw-'@' passwords are indistinguishable from '@' in a query value or
  // from several joined URLs, so redaction masks up to the last '@' and may hide a host,
  // but never leaks any password fragment.
  it.each([
    ["postgres://root:p@ss/x?y=z@prod-host/db", "postgres://[REDACTED]@prod-host/db"],
    ["postgres://root:p@h/x#frag@prod-host/db", "postgres://[REDACTED]@prod-host/db"],
    ["mysql://admin:Pa@ss.w0rd/q?k=1@db.internal:3306/app", "mysql://[REDACTED]@db.internal:3306/app"],
    ["postgres://root:a@b;x://cd@prod-host/db", "postgres://[REDACTED]@prod-host/db"],
    ["redis://:p@ss,http://evil@prod:6379", "redis://[REDACTED]@prod:6379"],
    ["postgres://root:ab;x://cd@prod-host/db", "postgres://[REDACTED]@prod-host/db"],
  ])("masks ambiguous raw-@ password %s through the last host", (input, expected) => {
    const redacted = redactHardGateText(input);
    expect(redacted).toBe(expected);
    expect(redactHardGateText(redacted)).toBe(redacted);
  });

  it("redacts historical unredacted blocker rows on read and recovery formatting", async () => {
    const { service, unattendedStore } = createHarness();
    await unattendedStore.insertLedger({
      id: "ul_legacy_secret",
      code: "B9",
      sessionId: "s-102",
      repoRoot: "/tmp/mira-test-102",
      batchId: "batch-legacy",
      kind: "blocker",
      topic: "hard-gate:db-migration",
      summary: '硬闸拦截 bash：PGPASSWORD=old_secret mysql -u root -pOldPass -h prod-host',
      detail: 'mysql://root:p/ss@prod-host:3306/app',
      question: '需要授权执行：PGPASSWORD=old_secret mysql -u root -pOldPass -h prod-host',
      scene: '{"command":"curl -d \'{\\"password\\":\\"short\\"}\'"}',
      source: "system",
      resolved: false,
      createdAt: 1000,
    });

    const blockers = await service.listBlockers({ includeResolved: false });
    expect(blockers).toHaveLength(1);
    const b = blockers[0]!;
    for (const field of [b.summary, b.detail ?? "", b.question ?? "", b.scene ?? ""]) {
      expect(field).not.toContain("old_secret");
      expect(field).not.toContain("OldPass");
      expect(field).not.toContain("p/ss");
      expect(field).not.toContain("short");
    }

    const recovery = formatBlockerRecoveryLines([
      {
        id: "ul_raw",
        code: "B10",
        sessionId: "s-102",
        repoRoot: "/tmp/mira-test-102",
        kind: "blocker",
        summary: "PGPASSWORD=raw_secret",
        scene: '{"password":"tiny"}',
        source: "system",
        resolved: false,
        createdAt: 1000,
      },
    ]);
    expect(recovery).not.toContain("raw_secret");
    expect(recovery).not.toContain("tiny");
    expect(recovery).toContain("[REDACTED]");
  });

  it("updates question and scene to the latest command when folding same-topic hard-gate blockers", async () => {
    const { kernel, service } = createHarness();
    await service.set({ scope: "all", on: true });

    const firstRecorded = waitForLedgerUpdate(kernel, (p) => p.action === "added");
    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: "s-102",
      event: {
        type: "approval.request",
        id: "req-fold-1",
        action: "bash",
        detail: {
          toolName: "bash",
          input: { command: "npm publish --tag alpha" },
        },
      },
    });
    await firstRecorded;

    const foldedUpdate = waitForLedgerUpdate(kernel, (p) => p.action === "updated");
    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: "s-102",
      event: {
        type: "approval.request",
        id: "req-fold-2",
        action: "bash",
        detail: {
          toolName: "bash",
          input: { command: "NPM_TOKEN=secret_tok_2 npm publish --tag beta" },
        },
      },
    });
    await foldedUpdate;

    const blockers = await service.listBlockers({ includeResolved: false });
    expect(blockers).toHaveLength(1);
    const b = blockers[0]!;
    expect(b.occurrences).toBe(2);
    expect(b.question).toContain("npm publish --tag beta");
    expect(b.question).not.toContain("npm publish --tag alpha");
    expect(b.question).not.toContain("secret_tok_2");
    expect(b.scene).toContain("npm publish --tag beta");
    expect(b.scene).toContain("NPM_TOKEN=[REDACTED]");
    expect(b.scene).not.toContain("secret_tok_2");
  });

  it("auto-closes unresolved hard-gate blockers when a session is delivered", async () => {
    const { kernel, service } = createHarness();
    await service.set({ scope: "all", on: true });

    const recordedDeliv = waitForLedgerUpdate(kernel, (p) => p.action === "added");
    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: "s-102",
      event: {
        type: "approval.request",
        id: "req-deliv-1",
        action: "bash",
        detail: {
          toolName: "bash",
          input: { command: "npm publish" },
        },
      },
    });
    await recordedDeliv;

    // Also add a non-hard-gate blocker to verify delivery closes hard-gate blockers accurately
    await service.logEntry({
      kind: "blocker",
      sessionId: "s-102",
      repoRoot: "/tmp/mira-test-102",
      topic: "ask:design",
      summary: "Need product confirmation",
      source: "lead",
    });

    expect(await service.listBlockers({ includeResolved: false })).toHaveLength(2);

    const resolvedOnDelivery = waitForLedgerUpdate(kernel, (p) => p.action === "resolved");
    kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
      sessionId: "s-102",
      delivery: {
        state: "delivered",
        archivable: true,
        pr: { number: 721, state: "merged" },
      },
    });
    await resolvedOnDelivery;

    const open = await service.listBlockers({ includeResolved: false });
    expect(open).toHaveLength(1);
    expect(open[0]!.topic).toBe("ask:design");

    const all = await service.listBlockers({ includeResolved: true });
    const hg = all.find((b) => b.topic === "hard-gate:publish-release-deploy");
    expect(hg?.resolved).toBe(true);
    expect(hg?.resolvedNote).toBe("session-delivered");
    expect(hg?.resolvedChoice).toBe("维持禁止");
  });
});

describe("hard gates registered after delivery stay open for the user", () => {
  it("keeps a post-delivery hard-gate blocker pending and grants a one-time retry on「放行一次」", async () => {
    const kernel = new Kernel();
    const unattendedStore = createMemoryUnattendedStore();
    kernel.services.register("store", { unattended: unattendedStore });

    let now = 2_000;
    const session: SessionSummary = {
      id: "s-786",
      runtimeId: "pi",
      cwd: "/tmp/mira-test-786",
      status: "running",
      createdAt: 1_000,
      permissionMode: "auto",
      permissionSource: "settings",
    };
    const realSessions = new SessionService(kernel, "runtime-mock");
    const beginPrompt = vi.fn(async () => undefined);
    const sessions = {
      getSession: (id: string) => (id === session.id ? session : undefined),
      listSessions: () => [session],
      listPendingApprovals: () => [],
      getAllowedWriteRoots: () => [],
      respond: vi.fn(async () => undefined),
      beginPrompt,
      grantHardGateOnce: realSessions.grantHardGateOnce.bind(realSessions),
    } as unknown as SessionService;

    const service = new UnattendedService(kernel, sessions, { now: () => now });
    await service.set({ scope: "all", on: true });

    const delivered = {
      sessionId: session.id,
      target: "repo",
      state: "delivered",
      archivable: true,
      shared: false,
      deliveredAt: 2_000,
      checkedAt: 2_000,
    } as const;
    kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
      sessionId: session.id,
      delivery: delivered,
    });
    await new Promise((r) => setTimeout(r, 10));

    // PR merged at t=2000; the delivered session keeps going and hits a production
    // hard gate at t=3000.
    now = 3_000;
    const recorded = waitForLedgerUpdate(kernel, (p) => p.action === "added");
    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: session.id,
      event: {
        type: "approval.request",
        id: "req-786-1",
        action: "bash",
        detail: {
          toolName: "bash",
          input: { command: "kubectl replace -f deploy.yaml" },
        },
      },
    });
    await recorded;

    // Later delivery checks and session updates still see `delivered`, with a newer
    // checkedAt but the same delivery instant: the new blocker must stay open.
    kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
      sessionId: session.id,
      delivery: { ...delivered, checkedAt: 4_000 },
    });
    kernel.events.emit(SESSION_UPDATED_TOPIC, {
      ...session,
      delivery: { ...delivered, checkedAt: 4_000 },
    });
    // A summary restored without a delivery instant cannot guess a cutoff either.
    const { deliveredAt: _deliveredAt, ...legacyDelivery } = delivered;
    kernel.events.emit(SESSION_UPDATED_TOPIC, {
      ...session,
      delivery: { ...legacyDelivery, checkedAt: 5_000 },
    });
    await new Promise((r) => setTimeout(r, 20));

    const open = await service.listBlockers({ includeResolved: false });
    expect(open).toHaveLength(1);
    expect(open[0]!.topic).toBe("hard-gate:publish-release-deploy");
    expect(open[0]!.createdAt).toBe(3_000);

    const res = await service.resolveBlocker(open[0]!.id, {
      choice: HARD_GATE_OPTION_ALLOW_ONCE,
      resumeSession: true,
      caller: "user",
    });
    expect(res.resolved).toBe(true);

    const consume = (
      realSessions as unknown as {
        consumeHardGateOnce(
          sid: string,
          tool: string,
          input: Record<string, unknown>,
        ): boolean;
      }
    ).consumeHardGateOnce.bind(realSessions);
    // 放行一次 grants exactly the gated command, once.
    expect(
      consume(session.id, "bash", { command: "kubectl replace -f deploy.yaml" }),
    ).toBe(true);
    expect(
      consume(session.id, "bash", { command: "kubectl replace -f deploy.yaml" }),
    ).toBe(false);
  });
});

describe("hard-gate destructive DB coverage (bare TRUNCATE, mongo, redis, heredoc, sqlcmd -S, URL query host)", () => {
  const cwd = "/tmp/mira-test-731";

  it("blocks remote/unknown DB destructive forms and keeps local/read-only commands allowed", () => {
    const blockedCmds = [
      // Bare TRUNCATE without TABLE keyword
      "psql -h prod-host -c 'TRUNCATE users'",
      "psql -c 'TRUNCATE users'",
      "mysql -h prod-host -e 'truncate public.users'",
      // mongo/mongosh drop / dropDatabase
      "mongosh --host prod-host --eval 'db.users.drop()'",
      "mongo 'mongodb://prod-host:27017/app' --eval 'db.dropDatabase()'",
      "mongosh 'mongodb+srv://cluster.example.com/app' --eval 'db.x.drop()'",
      "mongosh --eval 'db.x.drop()'",
      // redis destructive flush
      "redis-cli FLUSHALL",
      "redis-cli -h prod-host FLUSHDB",
      "redis-cli -h prod-host -a '' FLUSHALL",
      'redis-cli -h prod-host -a "" FLUSHALL',
      "redis-cli -u redis://prod-host:6379 FLUSHALL",
      "redis-cli --unix-socket='' FLUSHALL",
      // heredoc payload fed to DB clients (including `&`, `|`, `;` inside quoted args before `<<`)
      "mysql -h prod-host <<'SQL'\nDROP TABLE users;\nSQL",
      "mysql -h prod-host <<'SQL'\nTRUNCATE users;\nSQL",
      "mongosh 'mongodb://prod-host/app' <<'EOF'\ndb.users.drop()\nEOF",
      "mongosh \"mongodb://prod-host/app?retryWrites=true&w=majority\" <<'EOF'\ndb.users.drop()\nEOF",
      "redis-cli -h prod-host <<'EOF'\nFLUSHALL\nEOF",
      "redis-cli -h prod-host -a 'p|ss' <<'EOF'\nFLUSHALL\nEOF",
      "mysql -h prod-host -p'a;b&c|d' <<'SQL'\nDROP TABLE users;\nSQL",
      // heredoc payload with trailing pipe / command separator
      "redis-cli -h prod-host <<'EOF' | cat\nFLUSHALL\nEOF",
      "redis-cli -h prod <<EOF | cat\nFLUSHALL\nEOF",
      "redis-cli -h prod <<EOF ; true\nFLUSHALL\nEOF",
      "redis-cli -h prod << EOF | cat\nFLUSHALL\nEOF",
      "redis-cli -h prod <<- EOF ; true\n\tFLUSHALL\n\tEOF",
      "redis-cli -h prod-host <<'EOF'; true\nFLUSHALL\nEOF",
      "mongosh mongodb://prod/app <<EOF | cat\ndb.x.drop()\nEOF",
      "mongosh mongodb://prod/app <<EOF ; true\ndb.x.drop()\nEOF",
      "mongosh mongodb://prod/app << EOF | cat\ndb.x.drop()\nEOF",
      "mysql -h prod-host <<'SQL' | cat\nDROP TABLE users;\nSQL",
      // piped payloads into mongo / redis / sql clients (`|&`, newline after `|`, backslash continuation, C/ANSI-C escapes)
      "echo FLUSHALL | redis-cli -h prod-host",
      "echo FLUSHALL |& redis-cli -h prod-host",
      "echo FLUSHALL |\nredis-cli -h prod-host",
      "echo FLUSHALL | \\\nredis-cli -h prod-host",
      'printf "FLUSHALL\\n" | redis-cli -h prod-host',
      'printf "%s\\n" FLUSHALL | redis-cli -h prod-host',
      'printf "%s%s\\n" FLUSH ALL | redis-cli -h prod-host',
      'printf "%s\\n" "GET k" "FLUSHDB" | redis-cli -h prod-host',
      'echo -e "\\0106LUSHALL\\n" | redis-cli -h prod-host',
      "echo $'FLUSHALL' | redis-cli -h prod-host",
      "echo $'\\U00000046LUSHALL' | redis-cli -h prod-host",
      "echo $'FLUSHDB\\n' | redis-cli -h prod-host",
      "printf 'FLUSHDB' | redis-cli -h prod-host",
      "printf 'db.x.drop()' | mongosh 'mongodb://prod-host/app'",
      "printf 'db.x.drop()' | mongosh mongodb://prod-host/app",
      'printf "db.x.%s()\\n" drop | mongosh mongodb://prod-host/app',
      "printf 'db.x.drop()' |&\nmongosh mongodb://prod-host/app",
      "echo $'db.x.drop()' | mongosh mongodb://prod-host/app",
      "echo 'TRUNCATE users' | psql -h prod-host",
      "echo 'TRUNCATE users' | \\\n  psql -h prod-host",
      'printf "TRUNCATE users\\n" | psql -h prod-host',
      'printf "%s %s\\n" TRUNCATE users | psql -h prod-host',
      // Real destructive statements alongside string/regex literals or explicit remote host overriding local socket
      'psql -h prod-host -c "SELECT \'ok\'; TRUNCATE users"',
      'psql -h prod-host -c \'TRUNCATE "users"\'',
      "psql -h prod-host -c \"SELECT 'foo\\'; TRUNCATE users; --'\"",
      "mysql -h prod-host -e '/*!50000 TRUNCATE users */'",
      'mongosh --host prod-host --eval \'db.getCollection("users").drop()\'',
      'mongosh --host prod-host --eval \'db.users.find({name: /a"b/}); db.users.drop()\'',
      "redis-cli --unix-socket /tmp/redis.sock -h prod-host FLUSHALL",
      // Host-less invocations keep the existing fail-closed behavior
      "mysql -e \"DROP TABLE t\"",
      // DELETE without WHERE terminated by shell quotes must still match
      "psql 'postgres://localhost/db?host=prod-host' -c \"DELETE FROM t\"",
      "psql 'postgres://localhost/db?host=prod-host' -c 'DELETE FROM t'",
      // sqlcmd -S is a server flag, not a Unix socket
      "sqlcmd -S prod-host -Q 'DROP TABLE t'",
      "sqlcmd -Sprod-host -Q 'TRUNCATE t'",
      "sqlcmd -S prod-host -Q 'DROP TABLE t' --protocol=socket",
      // URL query host/hostaddr overrides
      "psql 'postgresql://localhost/db?host=prod-host' -c 'DROP TABLE t'",
      "psql 'postgresql://localhost/db?sslmode=require&host=prod-host' -c 'DROP TABLE t'",
      "psql 'postgres:///db?hostaddr=prod-host' -c 'DROP TABLE t'",
      // Reviewer counterexamples: comment line continuation, JS regex after keyword,
      // unspaced heredoc / here-string, and printf %q / %b / %c conservative handling
      "echo ok #\\\nredis-cli -h prod-host FLUSHALL",
      "(echo ok)#\\\nredis-cli -h prod-host FLUSHALL",
      "echo FLUSHALL | #\\\nredis-cli -h prod-host",
      'mongosh --host prod-host --eval \'typeof /"; db.users.drop(); "x"\'',
      "psql -h prod-host<<'SQL'\nDROP TABLE users;\nSQL",
      "psql -h prod-host<<<'DROP TABLE users'",
      "mongosh mongodb://prod-host/app<<'EOF'\ndb.users.drop()\nEOF",
      "redis-cli -h prod-host<<'EOF'\nFLUSHALL\nEOF",
      "redis-cli -h prod-host<<-'EOF'\n\tFLUSHALL\n\tEOF",
      "redis-cli -h prod-host<<<'FLUSHALL'",
      "printf '%q' FLUSHALL | redis-cli -h prod-host",
      "printf '%b' '\\0106LUSHALL' | redis-cli -h prod-host",
      "printf '%c' FLUSHALL | redis-cli -h prod-host",
      "redis-cli -h prod-host >/dev/null FLUSHALL",
      "redis-cli -h prod-host > /dev/null FLUSHALL",
      "redis-cli -h prod-host --tls-ciphers DEFAULT FLUSHALL",
      "redis-cli -h prod-host --unknown-opt val FLUSHALL",
      "sh -c 'echo FLUSHALL' | redis-cli -h prod-host",
      "python3 -c 'print(\"FLUSHALL\")' | redis-cli -h prod-host",
      "psql -h prod-host \\\r\n<<'SQL'\r\nDROP TABLE users;\r\nSQL",
      // P1-1: SQL/JS inline & line comments separating destructive keywords (client & upstream pipeline)
      "psql -h prod-host -c 'DROP/**/TABLE users'",
      "psql -h prod-host -c 'TRUNCATE/**/users'",
      "psql -h prod-host -c $'DROP -- x\\nTABLE users'",
      "psql -h prod-host -c 'DROP /* a /* b */ c */ TABLE users'",
      "psql -h prod-host -c 'DELETE/**/FROM/**/users'",
      "mysql -h prod-host -e '/*!50000 TRUNCATE*/ users'",
      "echo 'DROP/**/TABLE users' | psql -h prod-host",
      "printf 'TRUNCATE -- x\\nusers\\n' | psql -h prod-host",
      "mongosh --host prod-host --eval 'db.users.drop/*x*/()'",
      "mongosh 'mongodb://prod-host:27017/app' --eval 'db.users.drop/*x*/()'",
      "mongosh --host prod-host --eval 'db.users./*x*/dropDatabase/*y*/()'",
      "mongosh --host prod-host --eval $'db.users.drop//x\\n()'",
      "echo 'db.users.drop/*x*/()' | mongosh mongodb://prod-host/app",
      // P1-1 (round 2): `--` / `//` inside string literals before block-comment-obfuscated destructive statements
      'psql -h prod-host -c "SELECT \'--\'; DROP/**/TABLE users"',
      'mongosh --host prod-host --eval "x=\'//\';db.users.drop/*x*/()"',
      // P1-2: `#` after `)` (`$(cmd)#; ...`) and iterative comment-tail union fallback (including 4-level `${... #}` chain)
      "echo $(true)#; redis-cli -h prod-host FLUSHALL",
      "echo $((1+1))#; redis-cli -h prod-host FLUSHALL",
      `echo \${foo:- #}; redis-cli -h prod-host FLUSHALL`,
      `echo \${foo:- #}; psql -h prod-host <<'SQL'\nTRUNCATE users;\nSQL`,
      `: \${__a:-$(echo }) #}; : \${__b:-$(echo }) #}; : \${__c:-$(echo }) #}; : \${__d:-$(echo }) #}; redis-cli -h prod-host FLUSHALL`,
      // Known conservative limitation: `#` comment tails are checked for remote DB mutations
      // so comment-boundary misclassifications never bypass DB hard-gates.
      "echo ok #; redis-cli -h prod-host FLUSHALL",
      "echo hi # redis-cli -h prod-host FLUSHALL",
      // Known limitation (union fail-closed): destructive SQL/Mongo patterns inside string
      // literals of non-local DB client segments or upstream pipelines are conservatively gated
      // rather than stripping SQL/JS literals/comments (which opened parser-mismatch bypasses).
      'psql -h prod-host -c "SELECT \'truncate old logs\'"',
      'psql -h prod-host -c "SELECT \'drop table users\'"',
      'psql -h prod-host -c "SELECT \'delete from users\'"',
      'mysql -h prod-host -e \'SELECT "truncate old logs"\'',
      'echo "SELECT \'truncate old logs\'" | psql -h prod-host',
      'printf "SELECT \'%s\'\\n" "truncate old logs" | psql -h prod-host',
      'mongosh --host prod-host --eval \'db.users.find({title:"a.drop()"})\'',
      "mongosh --host prod-host --eval \"db.users.find({title:'db.dropDatabase()'})\"",
      'printf \'db.users.find({title:"a.drop()"})\' | mongosh mongodb://prod-host/app',
    ];
    for (const command of blockedCmds) {
      const m = matchHardGate({ toolName: "bash", input: { command }, cwd });
      expect(m.gated, command).toBe(true);
      expect(m.category, command).toBe("remote-db-mutation");
    }

    // Comment-tail fallback checks ALL hard-gate rules so comment-boundary misclassifications
    // (e.g. `: ${__a:-$(echo }) #}; ...`) never bypass non-DB gates either.
    // Known conservative limitation: plain comments containing hard-gated commands
    // (`echo hi # rm -rf /etc/demo`, `echo hi # cat ~/.mira/config.yml`) are conservatively gated.
    const commentTailBlockedNonDb: readonly { command: string; category: string }[] = [
      { command: `: \${__a:-$(echo }) #}; rm -rf /etc/demo`, category: "outside-delete" },
      { command: `: \${__a:-$(echo }) #}; cat ~/.mira/config.yml`, category: "secret-read" },
      { command: "echo hi # rm -rf /etc/demo", category: "outside-delete" },
      { command: "echo hi # cat ~/.mira/config.yml", category: "secret-read" },
    ];
    for (const item of commentTailBlockedNonDb) {
      const m = matchHardGate({ toolName: "bash", input: { command: item.command }, cwd });
      expect(m.gated, item.command).toBe(true);
      expect(m.category, item.command).toBe(item.category);
    }

    const allowedCmds = [
      // Local DB destructive operations remain allowed (including unspaced heredoc / here-string)
      "psql -h localhost -c 'TRUNCATE users'",
      "psql -h localhost<<'SQL'\nDROP TABLE users;\nSQL",
      "psql -h localhost<<<'DROP TABLE users'",
      "mysql -h localhost -e 'TRUNCATE logs'",
      "mysql -h localhost <<'SQL'\nDROP TABLE users;\nSQL",
      "sqlcmd -S localhost -Q 'DROP TABLE t'",
      "mongosh --host localhost --eval 'db.users.drop()'",
      "mongosh mongodb://localhost/app<<'EOF'\ndb.users.drop()\nEOF",
      "mongo 'mongodb://localhost:27017/app' --eval 'db.dropDatabase()'",
      "redis-cli -h localhost FLUSHALL",
      "redis-cli -h localhost<<'EOF'\nFLUSHALL\nEOF",
      "redis-cli -h 127.0.0.1 FLUSHDB",
      "redis-cli --unix-socket /tmp/redis.sock FLUSHALL",
      "redis-cli --unix-socket=/tmp/redis.sock FLUSHALL",
      "redis-cli -s /tmp/redis.sock FLUSHDB",
      "mongosh \"mongodb://localhost/app?retryWrites=true&w=majority\" <<'EOF'\ndb.users.drop()\nEOF",
      "redis-cli -h localhost -a 'p|ss' <<'EOF'\nFLUSHALL\nEOF",
      "psql 'postgresql://localhost/db?host=localhost' -c 'DROP TABLE t'",
      "psql 'postgresql://localhost/db?sslmode=require&host=127.0.0.1' -c 'DROP TABLE t'",
      "psql -h localhost -c 'DROP TABLE t' # local cleanup on non-prod-db",
      "rm -rf /tmp/mira-test-731/sub # see /",
      "cat README.md # see .env",
      "echo $(true)#",
      // Read-only remote commands and Redis string arguments (SQL regexes do not apply to redis-cli)
      "psql -h prod-host -c 'SELECT * FROM users'",
      "mysql -h prod-host -e 'SHOW TABLES'",
      "sqlcmd -S prod-host -Q 'SELECT 1'",
      "mongosh --host prod-host --eval 'db.users.find()'",
      "mongosh --host prod-host --eval 'db.users.find({title: /a\\.drop\\(\\)/})'",
      "redis-cli -h prod-host GET key",
      "redis-cli -h prod-host INFO",
      'redis-cli -h prod-host SET msg "truncate old logs"',
      'redis-cli -h prod-host SET msg "drop table users"',
      'printf "%s %s %s\\n" SET msg FLUSHALL | redis-cli -h prod-host',
      'echo "truncate old logs" | redis-cli -h prod-host -x SET msg',
      // Unix truncate tool is not SQL TRUNCATE
      "truncate -s 0 /tmp/mira-test-731.log",
      // Bare TRUNCATE wording in non-DB commands must not be flagged
      "git commit -m 'fix: truncate long titles'",
      'git commit -m "fix: truncate long titles"',
      // Quote-terminated DELETE wording in non-DB commands must not be flagged
      "git commit -m 'delete from cache'",
      'echo "delete from x"',
      'grep -n "truncate the" x',
      "echo truncate output",
      // Non-client heredoc with quoted `&`/`|` keeps strip behavior
      "echo 'a|b&c' <<'EOF'\nDROP TABLE users;\nEOF",
      // Redis read commands mentioning flush keywords are not FLUSHALL/FLUSHDB commands
      "redis-cli -h prod-host GET flushall",
      'printf "GET flushall\\n" | redis-cli -h prod-host',
      "echo $'INFO' | redis-cli -h prod-host",
      "echo FLUSHALL\nredis-cli -h prod-host INFO",
      "redis-cli -h prod-host INFO | grep flushall",
      "mongosh --host prod-host --eval 'db.users.find()' | grep drop(",
      // Local pipelines remain allowed
      "echo FLUSHALL | redis-cli -h localhost",
      "echo FLUSHALL |& redis-cli -h localhost",
      "echo FLUSHALL |\nredis-cli -h localhost",
      "echo FLUSHALL | \\\nredis-cli -h localhost",
      'printf "FLUSHALL\\n" | redis-cli -h localhost',
      "echo FLUSHALL | redis-cli --unix-socket /tmp/redis.sock",
    ];
    for (const command of allowedCmds) {
      expect(
        matchHardGate({ toolName: "bash", input: { command }, cwd }).gated,
        command,
      ).toBe(false);
    }

    // Host-less destructive DB commands stay fail-closed, with accurate reason wording.
    for (const command of ["redis-cli FLUSHALL", 'mysql -e "DROP TABLE t"']) {
      const m = matchHardGate({ toolName: "bash", input: { command }, cwd });
      expect(m.gated, command).toBe(true);
      expect(m.category, command).toBe("remote-db-mutation");
      expect(m.reason, command).toContain("无法确认主机");
    }
    expect(
      matchHardGate({ toolName: "bash", input: { command: "redis-cli FLUSHALL" }, cwd }).reason,
    ).toContain("-h localhost");
    expect(
      matchHardGate({ toolName: "bash", input: { command: 'mysql -e "DROP TABLE t"' }, cwd })
        .reason,
    ).not.toContain("Redis");
  });

  it("evaluates a ~50k-char printf format string with one %s and 10k arguments within 50ms and fails closed past output cap", () => {
    const fmt = `${"a".repeat(25_000)}%s${"b".repeat(25_000)}`;
    const safeArgs = Array.from({ length: 10_000 }, (_, i) => `val${i}`).join(" ");
    const safeCmd = `printf '${fmt}' ${safeArgs} | redis-cli -h prod-host`;

    const destructiveArgs = Array.from({ length: 10_000 }, (_, i) =>
      i === 9_999 ? "FLUSHALL" : `val${i}`,
    ).join(" ");
    const destructiveCmd = `printf '${fmt}' ${destructiveArgs} | redis-cli -h prod-host`;

    // Warm up JIT once on a tiny command before timing
    matchHardGate({ toolName: "bash", input: { command: "printf '%s' ok | redis-cli -h prod-host" }, cwd });

    const t0 = performance.now();
    const safeMatch = matchHardGate({ toolName: "bash", input: { command: safeCmd }, cwd });
    const safeElapsedMs = performance.now() - t0;
    expect(safeMatch.gated).toBe(false);
    expect(safeElapsedMs).toBeLessThan(50);

    const t1 = performance.now();
    const gatedMatch = matchHardGate({ toolName: "bash", input: { command: destructiveCmd }, cwd });
    const gatedElapsedMs = performance.now() - t1;
    expect(gatedMatch.gated).toBe(true);
    expect(gatedMatch.category).toBe("remote-db-mutation");
    expect(gatedElapsedMs).toBeLessThan(50);

    const doubleQuotedCmd = `printf "${fmt}\\n" ${destructiveArgs} | redis-cli -h prod-host`;
    const t2 = performance.now();
    const dqMatch = matchHardGate({ toolName: "bash", input: { command: doubleQuotedCmd }, cwd });
    const dqElapsedMs = performance.now() - t2;
    expect(dqMatch.gated).toBe(true);
    expect(dqMatch.category).toBe("remote-db-mutation");
    expect(dqElapsedMs).toBeLessThan(50);
  });
});

describe("quote-aware comment lexing and DB target detection", () => {
  const cwd = "/tmp/mira-test-750";

  const isGated = (command: string): boolean =>
    matchHardGate({ toolName: "bash", input: { command }, cwd }).gated;

  it("① does not treat comment markers inside string literals as comments", () => {
    const blocked = [
      `psql -h prod-host -c "SELECT '/*'; DROP/**/TABLE users"`,
      `psql -h prod-host -c 'SELECT "/*"; DROP/**/TABLE users'`,
      "psql -h prod-host -c $'SELECT \\'--\\'; DROP -- x\\nTABLE users'",
      "psql -h prod-host -c $'SELECT \\'/*\\'; DROP /* a /* b */ c */ TABLE users'",
      "psql -h prod-host -c 'SELECT $$/*$$; DROP/**/TABLE users'",
      `mongosh --host prod-host --eval "var x='/*';db.users.drop/**/()"`,
      "mongosh --host prod-host --eval $'x=\\'//\\';db.users.drop//x\\n()'",
      "mongosh --host prod-host --eval $'var x=\\'/*\\';db.users./*a*/dropDatabase/**/()'",
      `echo 'SELECT "/*"; DROP/**/TABLE users' | psql -h prod-host`,
      `printf 'var x="/*";db.users.drop/**/()' | mongosh mongodb://prod-host/app`,
    ];
    for (const command of blocked) {
      expect(isGated(command), command).toBe(true);
    }

    const allowed = [
      `psql -h prod-host -c "SELECT '/*' AS pattern"`,
      `psql -h prod-host -c "SELECT '--' AS separator"`,
      `mongosh --host prod-host --eval "var x='//'; print(x)"`,
      `psql -h localhost -c "SELECT '/*'; DROP/**/TABLE users"`,
      `mongosh --host localhost --eval "var x='/*';db.users.drop/**/()"`,
    ];
    for (const command of allowed) {
      expect(isGated(command), command).toBe(false);
    }
  });

  it("② fails closed on unrecognized --h* host abbreviations", () => {
    const blocked = [
      `mysql -h localhost --hos=prod -e 'DROP TABLE t'`,
      `mysql -h localhost --ho=prod -e 'DROP TABLE t'`,
      `mysql --host=localhost --h=prod -e 'DROP TABLE t'`,
      `mysql -h localhost --h prod -e 'DROP TABLE t'`,
      `psql -h localhost --hos=prod -c 'DROP TABLE t'`,
    ];
    for (const command of blocked) {
      const match = matchHardGate({ toolName: "bash", input: { command }, cwd });
      expect(match.gated, command).toBe(true);
      expect(match.reason ?? "", command).toContain("无法确认主机");
    }

    const allowed = [
      `mysql -h localhost --protocol=tcp -e 'DROP TABLE t'`,
      `mysql --host=localhost -e 'DROP TABLE t'`,
      `mysql -h localhost --help -e 'SELECT 1'`,
    ];
    for (const command of allowed) {
      expect(isGated(command), command).toBe(false);
    }
  });

  it("③ treats non-local mongosh/mongo positional host arguments as remote", () => {
    const blocked = [
      `mongosh --host localhost prod.example.com/db --eval 'db.x.drop()'`,
      `mongosh --host localhost 10.0.0.5:27017/app --eval 'db.x.drop()'`,
      `mongosh --host localhost 'prod.example.com/db' --eval 'db.x.drop()'`,
      `mongo --host localhost prod-host:27017 --eval 'db.dropDatabase()'`,
      `mongosh --host localhost --eval 'db.x.drop()' prod.example.com/db`,
    ];
    for (const command of blocked) {
      expect(isGated(command), command).toBe(true);
    }

    const allowed = [
      `mongosh --host localhost localhost/db --eval 'db.x.drop()'`,
      `mongosh localhost/app --eval 'db.x.drop()'`,
      `mongosh --host localhost --eval 'db.users.drop()'`,
      `mongosh --host localhost --quiet --eval 'db.users.drop()'`,
      `mongosh --host localhost --eval 'db.users.drop()' > /tmp/mira-750.log`,
      `mongosh mongodb://localhost/app <<'EOF'\ndb.users.drop()\nEOF`,
    ];
    for (const command of allowed) {
      expect(isGated(command), command).toBe(false);
    }
  });

  it("④ matches redis flush lines without quadratic whitespace backtracking", () => {
    expect(isGated("echo '\n\n  FLUSHALL' | redis-cli -h prod-host")).toBe(true);

    const payload = "\n".repeat(60_000) + "GET key";
    const command = `echo '${payload}' | redis-cli -h prod-host`;
    // Warm up the matcher so JIT/import noise does not affect the timing check.
    matchHardGate({ toolName: "bash", input: { command: `echo '${"\n".repeat(200)}GET key' | redis-cli -h prod-host` }, cwd });
    const started = performance.now();
    const match = matchHardGate({ toolName: "bash", input: { command }, cwd });
    const elapsedMs = performance.now() - started;
    expect(match.gated).toBe(false);
    expect(elapsedMs).toBeLessThan(100);
  });

  it("⑤ supports schema-qualified and quoted table names in DELETE detection", () => {
    const blocked = [
      `psql -h prod-host -c 'DELETE FROM public.users;'`,
      `psql -h prod-host -c 'DELETE FROM "users";'`,
      `psql -h prod-host -c 'DELETE FROM "public"."users";'`,
      "psql -h prod-host -c 'DELETE FROM `users`;'",
      `sqlcmd -S prod-host -Q 'DELETE FROM [dbo].[users];'`,
      `psql -h prod-host -c 'DELETE FROM public.users'`,
      `psql -h prod-host -c 'DELETE FROM "users"'`,
      `mysql -h prod-host -e 'DELETE FROM app.users WHERE 1=1'`,
      `echo 'DELETE FROM public.users;' | psql -h prod-host`,
    ];
    for (const command of blocked) {
      expect(isGated(command), command).toBe(true);
    }

    const allowed = [
      `psql -h localhost -c 'DELETE FROM public.users;'`,
      `psql -h localhost -c 'DELETE FROM "users";'`,
      `git commit -m 'delete from public.cache'`,
      `echo "delete from public.users"`,
    ];
    for (const command of allowed) {
      expect(isGated(command), command).toBe(false);
    }
  });

  it.each([
    `psql -h prod-host -c 'SELECT 1 AS a$b$; DROP/**/TABLE users'`,
    `mysql -h prod-host -e 'SELECT 1 AS a$b$; DROP/**/TABLE users'`,
    `psql -h prod-host -c 'SELECT 1 AS a$b$; DROP -- x
TABLE users'`,
    `psql -h prod-host -c "SELECT \\$é\\$it's\\$é\\$; DROP/**/TABLE users"`,
    `psql -h prod-host -c "SELECT E'\\\\'', 'a\\\\' ; DROP/**/TABLE users; SELECT '1'"`,
    `psql -h prod-host -c $'SELECT \\'it\\'\\'s\\'; DROP/**/TABLE users'`,
    `psql -h prod-host -c "SELECT 'x; DROP/**/TABLE users"`,
    `python3 -c "print('DROP/**/TABLE users')" | psql -h prod-host`,
    `node -e "console.log('DROP/**/TABLE users')" | psql -h prod-host`,
    `awk 'BEGIN{print "DROP/**/TABLE users"}' | psql -h prod-host`,
    `perl -e 'print "DROP/**/TABLE users\\n"' | mysql -h prod-host`,
    `echo "SELECT 'x'; DROP/**/TABLE users" | psql -h prod-host`,
    `psql -h prod-host -v name=O\\'Brien <<EOF
DROP/**/TABLE users;
EOF`,
    `psql -h prod-host <<'EOF'
SELECT 'it''s';
DROP/**/TABLE users;
EOF`,
    `psql -h prod-host <<EOF
SELECT 1 AS a\$b\$;
DROP/**/TABLE users;
EOF`,
    "psql -h prod-host -c \"`echo DROP/**/TABLE users`\"",
    `psql -h prod-host -c "$(echo 'DROP/**/TABLE users')"`,
  ])("blocks SQL regression: %s", (command) => {
    expect(isGated(command), command).toBe(true);
  });

  it.each([
    `mongosh --host prod-host --eval "x=/'/;db.users.drop/**/()"`,
    `mongosh --host prod-host --eval 'x=/"/;db.users.drop/**/()'`,
    "mongosh --host prod-host --eval 'x=`${\"`\"}`;db.users.drop/**/()'",
    `mongosh --host prod-host --eval "x=/'/;db.users.drop// c
()"`,
    `python3 -c "print('db.users.drop/**/()')" | mongosh --host prod-host`,
  ])("blocks Mongo regression: %s", (command) => {
    expect(isGated(command), command).toBe(true);
  });

  it.each([
    `printf '\\vFLUSHALL\\n' | redis-cli -h prod-host`,
    `printf '\\fFLUSHALL\\n' | redis-cli -h prod-host`,
    `redis-cli -h prod-host <<< $'\\vFLUSHALL'`,
    `echo -e 'GET a\\n\\vFLUSHDB' | redis-cli -h prod-host`,
  ])("blocks redis vertical-tab/form-feed regression: %s", (command) => {
    expect(isGated(command), command).toBe(true);
  });
});

describe("destructive DB commands in wrappers, heredocs, and opaque stdin", () => {
  const cwd = "/tmp/mira-test-751";
  const isGated = (command: string): boolean =>
    matchHardGate({ toolName: "bash", input: { command }, cwd }).gated;

  it.each([
    `redis-cli -h prod-host EVAL "return 1" 0`,
    `redis-cli -h prod-host EVALSHA abc 0`,
    `redis-cli -h prod-host FCALL fn 0`,
    `redis-cli -h prod-host DEL key`,
    `redis-cli -h prod-host UNLINK key`,
    `redis-cli -h prod-host --eval script.lua key`,
    `redis-cli -h prod-host --eval=script.lua key`,
    `echo "DEL key" | redis-cli -h prod-host`,
    `echo "EVAL script 0" | redis-cli -h prod-host`,
    `redis-cli -h prod-host <<< "DEL key"`,
    `redis-cli -h prod-host <<< "UNLINK key"`,
    `redis-cli -h prod-host <<< "EVALSHA abc 0"`,
    `redis-cli -h prod-host <<< "FCALL fn 0"`,
  ])("① blocks destructive redis commands: %s", (command) => {
    expect(isGated(command), command).toBe(true);
  });

  it.each([
    `redis-cli -h localhost DEL key`,
    `redis-cli -h localhost EVAL "return 1" 0`,
    `redis-cli -h prod-host GET key`,
    `redis-cli -h prod-host GET del`,
    `redis-cli -h prod-host SET msg "DEL key"`,
    `redis-cli -h prod-host INFO | grep del`,
    `printf "GET del\\n" | redis-cli -h prod-host`,
  ])("① allows non-destructive or local redis commands: %s", (command) => {
    expect(isGated(command), command).toBe(false);
  });

  it.each([
    `mongosh --host prod-host --eval 'db.users.deleteMany({})'`,
    `mongosh --host prod-host --eval 'db.users.deleteOne({_id: 1})'`,
    `mongosh --host prod-host --eval 'db.users.findOneAndDelete({})'`,
    `mongosh --host prod-host --eval 'db.users.remove({})'`,
    `mongosh --host prod-host --eval 'db.users.bulkWrite([{deleteOne: {filter: {}}}])'`,
    `mongosh --host prod-host --eval 'db.users.bulkWrite([{deleteMany: {filter: {}}}])'`,
    `mongo prod-host/app --eval 'db.users.remove({})'`,
    `echo "db.users.deleteMany({})" | mongosh prod-host`,
  ])("① blocks destructive mongo commands: %s", (command) => {
    expect(isGated(command), command).toBe(true);
  });

  it.each([
    `mongosh --host localhost --eval 'db.users.deleteMany({})'`,
    `mongosh --host prod-host --eval 'db.users.findOne({})'`,
    `mongosh --host prod-host --eval 'db.users.updateOne({}, {$set: {a: 1}})'`,
    `mongosh --host prod-host --eval 'db.users.bulkWrite([{insertOne: {document: {}}}])'`,
  ])("① allows non-destructive or local mongo commands: %s", (command) => {
    expect(isGated(command), command).toBe(false);
  });

  it.each([
    `cat <<EOF | psql -h prod-host\nDROP TABLE users;\nEOF`,
    `cat <<'EOF' | mysql -h prod-host\nDROP TABLE users;\nEOF`,
    `cat <<EOF | redis-cli -h prod-host\nDEL key\nEOF`,
    `cat <<EOF | redis-cli -h prod-host\nEVAL "return 1" 0\nEOF`,
    `cat <<EOF | mongosh prod-host\ndb.users.deleteMany({})\nEOF`,
    `cat <<< "DROP TABLE users" | psql -h prod-host`,
    `cat <<< "DEL key" | redis-cli -h prod-host`,
    `cat <<< "db.users.drop()" | mongosh prod-host`,
  ])("② blocks heredoc/here-string piped to DB client: %s", (command) => {
    expect(isGated(command), command).toBe(true);
  });

  it.each([
    `cat <<EOF | psql -h prod-host\nSELECT 1;\nEOF`,
    `cat <<< "SELECT 1" | psql -h prod-host`,
    `cat <<EOF | redis-cli -h prod-host\nGET key\nEOF`,
    `cat <<< "GET key" | redis-cli -h prod-host`,
    `cat <<EOF | psql -h localhost\nDROP TABLE users;\nEOF`,
    `cat <<'EOF' | mongosh mongodb://localhost/app\ndb.users.drop()\nEOF`,
  ])("② allows safe heredoc/here-string or local target: %s", (command) => {
    expect(isGated(command), command).toBe(false);
  });

  it.each([
    `ssh prod-host "psql -c \\"DROP TABLE users\\""`,
    `ssh prod-host "psql -c \\"DELETE FROM users\\""`,
    `ssh prod-host "mysql -e 'DROP TABLE users'"`,
    `ssh prod-host "redis-cli FLUSHALL"`,
    `ssh prod-host "redis-cli DEL key"`,
    `ssh prod-host "mongosh --eval 'db.users.deleteMany({})'"`,
    `ssh prod-host "psql -h localhost -c \\"DROP TABLE users\\""`,
    `ssh prod-host "redis-cli -h localhost DEL key"`,
    `ssh -p 2222 -o StrictHostKeyChecking=no prod-host "psql -c 'DROP TABLE users'"`,
    `ssh user@prod-host "psql -c 'DROP TABLE users'"`,
    `ssh ssh://prod-host "psql -c 'DROP TABLE users'"`,
    `ssh localhost "psql -h prod-host -c 'DROP TABLE users'"`,
    `docker exec db psql -h prod-host -c "DROP TABLE users"`,
    `docker exec -it db redis-cli -h prod-host DEL key`,
    `docker exec db mongosh prod-host --eval "db.users.deleteMany({})"`,
    `docker exec db mysql -h prod-host -e "DROP TABLE users"`,
    `docker -H tcp://prod-host:2375 exec db psql -h localhost -c "DROP TABLE users"`,
    `DOCKER_HOST=tcp://prod-host:2375 docker exec db psql -h localhost -c "DROP TABLE users"`,
    `docker compose exec db psql -h prod-host -c "DROP TABLE users"`,
    `docker-compose exec db psql -h prod-host -c "DROP TABLE users"`,
    `kubectl exec pod -- psql -h prod-host -c "DROP TABLE users"`,
    `kubectl exec -it -n prod pod -- redis-cli -h prod-host DEL key`,
    `kubectl exec pod -c db -- mongosh prod-host --eval "db.users.deleteMany({})"`,
    `kubectl exec pod -- psql -h localhost -c "DROP TABLE users"`,
  ])("③ blocks destructive commands wrapped by ssh/docker/kubectl: %s", (command) => {
    expect(isGated(command), command).toBe(true);
  });

  it.each([
    `ssh localhost "psql -h localhost -c \\"DROP TABLE users\\""`,
    `ssh 127.0.0.1 "redis-cli -h localhost DEL key"`,
    `docker exec db psql -h localhost -c "DROP TABLE users"`,
    `docker exec db redis-cli -h localhost DEL key`,
    `docker -H unix:///var/run/docker.sock exec db psql -h localhost -c "DROP TABLE users"`,
  ])("③ allows local inner commands or local ssh host: %s", (command) => {
    expect(isGated(command), command).toBe(false);
  });

  it.each([
    `git commit -m "drop table users"`,
    `git commit -m "delete from public.users"`,
    `git commit -m "prisma migrate deploy"`,
    `git commit -m "redis-cli -h prod-host FLUSHALL"`,
    `git log --grep="drop table users"`,
    `echo "drop table users"`,
    `echo "truncate users"`,
    `printf "drop table users\\n"`,
    `grep -n "drop table users" README.md`,
    `rg "delete from users" docs`,
    `cat notes.md`,
  ])("④ allows non-client text/inspection commands containing SQL words: %s", (command) => {
    expect(isGated(command), command).toBe(false);
  });

  it.each([
    `awk 'BEGIN{print "DROP TABLE users"}'`,
    `sed -n '/DROP TABLE users/p' notes.txt`,
    `bash -c "psql -h prod-host -c 'DROP TABLE users'"`,
    `bash -lc "redis-cli -h prod-host FLUSHALL"`,
    `eval "psql -h prod-host -c 'DROP TABLE users'"`,
    `eval "redis-cli -h prod-host FLUSHALL"`,
    `find . -exec psql -h prod-host -c "DROP TABLE users" \\;`,
    `git rebase --exec "psql -h prod-host -c 'DROP TABLE users'"`,
    `git bisect run psql -h prod-host -c "DROP TABLE users"`,
    `rg --pre "psql -h prod-host -c 'DROP TABLE users'" pattern`,
    `git -c alias.x='psql -h prod-host -c "DROP TABLE users"' x`,
  ])("④ keeps blocking executing wrappers and unparsed interpreters: %s", (command) => {
    expect(isGated(command), command).toBe(true);
  });

  it.each([
    `cat drop.js | mongosh prod-host`,
    `cat drop.sql | psql -h prod-host`,
    `cat cmds.txt | redis-cli -h prod-host`,
    `git show HEAD:drop.sql | psql -h prod-host`,
    `grep DROP drop.sql | psql -h prod-host`,
    `cat drop.js | ssh prod-host mongosh`,
    `psql -h prod-host < drop.sql`,
    `psql -h prod-host <drop.sql`,
    `psql -h prod-host -f script.sql`,
    `psql -h prod-host --file script.sql`,
    `psql -h prod-host --file=script.sql`,
    `mongosh prod-host --file drop.js`,
    `mongosh prod-host -f drop.js`,
    `sqlcmd -S prod-host -i script.sql`,
    `redis-cli -h prod-host < cmds.txt`,
    `ssh prod-host "psql" < drop.sql`,
    `ssh prod-host "psql -h prod-host" < drop.sql`,
  ])("⑤ fails closed when DB client stdin comes from an opaque file or command: %s", (command) => {
    expect(isGated(command), command).toBe(true);
  });

  it.each([
    `psql -h localhost < drop.sql`,
    `psql -h localhost -f script.sql`,
    `psql -h prod-host -f -`,
    `mongosh localhost --file drop.js`,
    `redis-cli -h localhost < cmds.txt`,
    `cat drop.js | mongosh localhost`,
    `cat drop.js | ssh localhost "mongosh --host localhost"`,
    `echo "SELECT 1" | psql -h prod-host`,
    `printf "SELECT 1" | psql -h prod-host`,
  ])("⑤ allows local targets or statically visible inline stdin: %s", (command) => {
    expect(isGated(command), command).toBe(false);
  });

  it("⑤ explains opaque stdin in the hard-gate reason", () => {
    const match = matchHardGate({
      toolName: "bash",
      input: { command: "cat drop.js | mongosh prod-host" },
      cwd,
    });
    expect(match.gated).toBe(true);
    expect(match.reason ?? "").toContain("标准输入来自文件或无法静态判定的命令");
  });

  it.each([
    `echo "drop table users" | ssh prod-host psql`,
    `printf 'DELETE FROM t' | ssh prod-host psql`,
    `echo "DEL key" | ssh prod-host redis-cli`,
    `echo "db.users.deleteMany({})" | ssh prod-host mongosh`,
    `ssh prod-host psql -c "DROP TABLE users"`,
    `ssh prod-host mysql -e "DROP TABLE users"`,
    `ssh prod-host redis-cli FLUSHALL`,
    `ssh -p 22 -i key -o StrictHostKeyChecking=no -l user -J jump prod-host psql -c "DROP TABLE users"`,
    `ssh -- prod-host psql -c "DROP TABLE users"`,
    `echo "DROP TABLE t" | ssh prod-host -- psql`,
    `echo "DROP TABLE t" | ssh -l u -J jump prod-host -- psql`,
    `ssh prod-host -- psql -c 'DROP TABLE t'`,
    `ssh prod-host -- redis-cli FLUSHALL`,
    `echo "DROP TABLE users" | ssh -p 22 prod-host psql`,
    `ssh prod-host psql <<EOF\nDROP TABLE users;\nEOF`,
    `ssh prod-host psql <<< "DROP TABLE users"`,
    `ssh prod-host psql < drop.sql`,
    `cat drop.sql | ssh prod-host psql`,
    `cat <<EOF | ssh prod-host psql\nDROP TABLE users;\nEOF`,
  ])("⑥ blocks ssh remote DB client with unquoted args or stdin: %s", (command) => {
    expect(isGated(command), command).toBe(true);
  });

  it.each([
    `ssh prod-host psql <<EOF\nSELECT 1;\nEOF`,
    `ssh prod-host psql <<< "SELECT 1"`,
    `echo "SELECT 1" | ssh prod-host psql`,
    `echo "GET key" | ssh prod-host redis-cli`,
    `echo "SELECT 1" | ssh localhost "psql -h localhost"`,
    `ssh localhost "psql -h localhost" <<EOF\nDROP TABLE t\nEOF`,
    `cat <<EOF | ssh prod-host psql\nSELECT 1;\nEOF`,
  ])("⑥ allows safe ssh remote DB client stdin or local target: %s", (command) => {
    expect(isGated(command), command).toBe(false);
  });

  it.each([
    `docker exec db psql -c "DROP TABLE t"`,
    `docker exec -i db psql <<EOF\nDROP TABLE t\nEOF`,
    `echo "DROP TABLE t" | docker exec -i db psql`,
    `printf 'DELETE FROM t' | docker exec -i db psql`,
    `echo "DEL key" | docker exec -i db redis-cli`,
    `echo "db.users.deleteMany({})" | docker exec -i db mongosh`,
    `cat drop.sql | docker exec -i db psql`,
    `kubectl exec pod -- psql -c "DROP TABLE t"`,
    `kubectl exec -i pod -- psql <<EOF\nDROP TABLE t\nEOF`,
    `echo "DROP TABLE t" | kubectl exec -i pod -- psql`,
    `printf 'DELETE FROM t' | kubectl exec -i pod -- psql`,
    `cat <<EOF | kubectl exec -i pod -- psql\nDROP TABLE t\nEOF`,
    `kubectl exec -i pod -- psql -h localhost <<EOF\nDROP TABLE t\nEOF`,
  ])("⑦ blocks docker/kubectl exec DB client with unquoted args or stdin: %s", (command) => {
    expect(isGated(command), command).toBe(true);
  });

  it.each([
    `docker exec -i db psql <<EOF\nSELECT 1;\nEOF`,
    `echo "SELECT 1" | docker exec -i db psql`,
    `docker exec -i db psql -h localhost <<EOF\nDROP TABLE t\nEOF`,
    `echo "GET key" | docker exec -i db redis-cli`,
    `kubectl exec -i pod -- psql <<EOF\nSELECT 1;\nEOF`,
    `echo "SELECT 1" | kubectl exec -i pod -- psql`,
    `cat <<EOF | kubectl exec -i pod -- psql\nSELECT 1;\nEOF`,
  ])("⑦ allows safe docker/kubectl exec stdin or local target: %s", (command) => {
    expect(isGated(command), command).toBe(false);
  });

  // Cross-vendor review regressions: every counterexample must be gated.
  it.each([
    // P0-1 safe-text exemption must not hide executable substitutions / env / git options
    `echo $(psql -h prod.db -c 'drop table users')`,
    `git commit -m "$(psql -h prod.db -c 'drop table users')"`,
    "echo `psql -h prod.db -c 'drop table users'`",
    `grep foo <(psql -h prod.db -c 'drop table users')`,
    `mkdir "$(psql -h prod.db -c 'drop table users')"`,
    `echo hi; echo "$(psql -h prod.db -c 'drop table users')"`,
    `find . -exec git commit -m "$(psql -h prod.db -c 'drop table users')" \\;`,
    `sh -c "echo \\$(psql -h prod.db -c 'drop table users')"`,
    `eval "echo \\$(psql -h prod.db -c 'drop table users')"`,
    `GIT_PAGER="psql -h prod.db -c 'drop table users'" git log`,
    `GIT_EXTERNAL_DIFF="psql -h prod.db -c 'drop table users'" git diff`,
    `LESSOPEN="|psql -h prod.db -c 'drop table users' %s" less README.md`,
    `git fetch --upload-pack="psql -h prod.db -c 'drop table users'" .`,
    `git ls-remote --upload-pack "psql -h prod.db -c 'drop table users'" .`,
    `git grep -O"psql -h prod.db -c 'drop table users'" foo`,
    `git config alias.x "!psql -h prod.db -c 'drop table users'" && git x`,
    `bat --paging=always --pager "psql -h prod.db -c 'drop table users'" README.md`,
  ])("review P0-1 blocks executable safe-text bypass: %s", (command) => {
    expect(isGated(command), command).toBe(true);
  });

  it.each([
    // P0-2 ssh localhost destination only; options can redirect the host
    `ssh -J prod.example.com localhost "psql -h localhost -c 'drop table users'"`,
    `ssh -o HostName=prod.example.com localhost "psql -h localhost -c 'drop table users'"`,
    `ssh -oHostName=prod.example.com localhost "psql -h localhost -c 'drop table users'"`,
    `ssh -o ProxyJump=prod.example.com localhost "psql -h localhost -c 'drop table users'"`,
    `ssh -oProxyCommand='ssh prod nc %h %p' localhost "psql -h localhost -c 'drop table users'"`,
    `ssh -F ./prod_cfg localhost "psql -h localhost -c 'drop table users'"`,
    `ssh -p 2222 127.0.0.1 "psql -h localhost -c 'drop table users'"`,
    `ssh localhost -- "psql -h localhost -c 'drop table users'"`,
    `ssh -- localhost "psql -h localhost -c 'drop table users'"`,
    `echo 'drop table users;' | ssh -J prod localhost psql -h localhost`,
    `sh -c "ssh -J prod.example.com localhost \\"psql -h localhost -c 'drop table users'\\""`,
    `sh -c "sh -c \\"ssh -J prod.example.com localhost \\\\\\"psql -h localhost -c 'drop table users'\\\\\\"\\""`,
  ])("review P0-2 blocks ssh options that force remote execution: %s", (command) => {
    expect(isGated(command), command).toBe(true);
  });

  it.each([
    // P0-3 positional args / argv passed to inline scripts and stdin scripts
    `bash -c 'psql -h "$0" -c "$1"' prod.db 'drop table users'`,
    `sh -c '"$@"' _ psql -h prod.db -c 'drop table users'`,
    `python3 -c 'import sys,os; os.system(sys.argv[1])' "psql -h prod.db -c 'drop table users'"`,
    `node -e 'require("child_process").execSync(process.argv[1])' "psql -h prod.db -c 'drop table users'"`,
    `find . -maxdepth 0 -exec sh -c 'psql -h "$1" -c "$2"' _ prod.db 'drop table users' \\;`,
    `bash -s -- prod.db 'drop table users' <<< 'psql -h "$1" -c "$2"'`,
  ])("review P0-3 blocks positional-argument script bypass: %s", (command) => {
    expect(isGated(command), command).toBe(true);
  });

  it.each([
    // P0-4 exec value options must be consumed, unknown long options fail closed
    `kubectl exec --pod-running-timeout 1m git -- psql -h prod.db -c 'drop table users'`,
    `docker compose exec --index 1 git psql -h prod.db -c 'drop table users'`,
    `kubectl exec --unknown-flag pod -- psql -h prod.db -c 'drop table users'`,
    `docker exec --unknown-flag db psql -h prod.db -c 'drop table users'`,
    `kubectl --unknown-flag=1 exec pod -- psql -h prod.db -c 'drop table users'`,
    `docker --unknown-flag=1 exec db psql -h prod.db -c 'drop table users'`,
    `docker compose --unknown-flag=1 exec db psql -h prod.db -c 'drop table users'`,
  ])("review P0-4 blocks exec value-option bypass: %s", (command) => {
    expect(isGated(command), command).toBe(true);
  });

  it.each([
    // P1-5 kubectl exec is always remote; docker context selects a remote daemon
    `kubectl exec pod -- psql -h localhost -c 'drop table users'`,
    `kubectl exec -n prod -c pg pod -- psql -h localhost -c 'drop table users'`,
    `kubectl --context prod exec pod -- psql -h localhost -c 'drop table users'`,
    `docker --context prod exec db psql -h localhost -c 'drop table users'`,
    `DOCKER_CONTEXT=prod docker exec db psql -h localhost -c 'drop table users'`,
    `cat <<EOF | kubectl exec -i pod -- psql -h localhost\ndrop table users;\nEOF`,
  ])("review P1-5 blocks remote kubectl/docker context: %s", (command) => {
    expect(isGated(command), command).toBe(true);
  });

  const quoteShell = (text: string): string => `'${text.replace(/'/g, "'\\''")}'`;
  const nestedShell = (layers: number, inner: string): string => {
    let out = inner;
    for (let i = 0; i < layers; i++) out = `sh -c ${quoteShell(out)}`;
    return out;
  };
  const nestedCases = [4, 5].flatMap((layers) =>
    [
      `redis-cli -h prod.r flushall`,
      `redis-cli -h prod.r eval 'return 1' 0`,
      `redis-cli -h prod.r del k`,
      `mongosh mongodb://prod.m/app --eval 'db.u.deleteMany({})'`,
      `mongosh mongodb://prod.m/app --eval 'db.u.drop()'`,
    ].map((inner) => nestedShell(layers, inner)),
  );
  it.each(nestedCases)("review P1-6 blocks 4/5-layer nested shell: %s", (command) => {
    expect(isGated(command), command).toBe(true);
  });

  it.each([
    // P1-7 heredoc/here-string bodies consumed by shell or ssh
    `ssh prod.example.com 'bash -s' <<EOF\npsql -c 'drop table users'\nEOF`,
    `ssh prod.example.com <<EOF\npsql -c 'drop table users'\nEOF`,
    `cat <<EOF | ssh prod.example.com\npsql -c 'drop table users'\nEOF`,
    `cat <<EOF | sh\npsql -h prod.db -c 'drop table users'\nEOF`,
    `cat <<EOF |\ndrop table users;\nEOF\npsql -h prod.db`,
    `ssh prod.example.com 'bash -s' <<< "psql -c 'drop table users'"`,
    `ssh prod.example.com <<< "psql -c 'drop table users'"`,
  ])("review P1-7 blocks heredoc/here-string shell stdin bypass: %s", (command) => {
    expect(isGated(command), command).toBe(true);
  });
});

describe("DB host option fail-closed, non-ASCII dollar tags, DELETE variants, delete backtracking", () => {
  const cwd = "/tmp/mira-test-759";
  const gate = (command: string) =>
    matchHardGate({ toolName: "bash", input: { command }, cwd });

  it.each([
    `mysql -h localhost --loose-host=prod -e 'DROP TABLE t'`,
    `mysql -h localhost --loose-hos=prod -e 'DROP TABLE t'`,
    `mysql -h localhost --maximum-host=prod -e 'DROP TABLE t'`,
    `psql -h localhost --loose-host=prod -c 'DROP TABLE t'`,
  ])("① fails closed on --loose-/--maximum- host wrappers: %s", (command) => {
    const match = gate(command);
    expect(match.gated, command).toBe(true);
    expect(match.category, command).toBe("remote-db-mutation");
    expect(match.reason ?? "", command).toContain("无法确认主机");
  });

  it.each([
    `mysql -h localhost --hos=prod -e 'DROP TABLE t'`,
    `mysql -h localhost --ho=prod -e 'DROP TABLE t'`,
    `mysql -h localhost --h=prod -e 'DROP TABLE t'`,
    `psql -h localhost --hos=prod -c 'DROP TABLE t'`,
    `psql -h localhost --h prod -c 'DROP TABLE t'`,
  ])("② fails closed on --h* host prefix abbreviations: %s", (command) => {
    const match = gate(command);
    expect(match.gated, command).toBe(true);
    expect(match.category, command).toBe("remote-db-mutation");
    expect(match.reason ?? "", command).toContain("无法确认主机");
  });

  it.each([
    `mysql -h localhost -Bhprod -e 'DROP TABLE t'`,
    `mysql -h localhost -Xhprod -e 'DROP TABLE t'`,
    `psql -h localhost -Xhprod -c 'DROP TABLE t'`,
    `psql -h localhost -Bhprod -c 'DROP TABLE t'`,
  ])("③ fails closed on merged short options carrying -h: %s", (command) => {
    const match = gate(command);
    expect(match.gated, command).toBe(true);
    expect(match.category, command).toBe("remote-db-mutation");
    expect(match.reason ?? "", command).toContain("无法确认主机");
  });

  it.each([
    `mysql -h localhost --login-path=prod -e 'DROP TABLE t'`,
    `mysql -h localhost --login-path prod -e 'DROP TABLE t'`,
    `mysql -h localhost --login-p=prod -e 'DROP TABLE t'`,
    `mysql -h localhost --defaults-file=/tmp/prod.cnf -e 'DROP TABLE t'`,
    `mysql -h localhost --defaults-extra-file=/tmp/prod.cnf -e 'DROP TABLE t'`,
    `mysql -h localhost --defaults-group-suffix=prod -e 'DROP TABLE t'`,
  ])("④ fails closed on host-source config options: %s", (command) => {
    const match = gate(command);
    expect(match.gated, command).toBe(true);
    expect(match.category, command).toBe("remote-db-mutation");
    expect(match.reason ?? "", command).toContain("无法确认主机");
  });

  it.each([
    `psql -h prod-host -c 'SELECT $é$ /* $é$; DROP/**/TABLE users'`,
    `psql -h prod-host -c 'SELECT $标签$ /* $标签$; DROP/**/TABLE users'`,
  ])("⑤ blocks non-ASCII dollar-quote tags hiding DROP: %s", (command) => {
    expect(gate(command).gated, command).toBe(true);
  });

  it.each([
    `psql -h prod-host -c 'DELETE FROM ONLY t'`,
    `psql -h prod-host -c 'DELETE FROM ONLY public.users'`,
    `psql -h prod-host -c 'DELETE FROM t AS u'`,
    `psql -h prod-host -c 'DELETE FROM users AS u'`,
    `psql -h prod-host -c 'DELETE FROM public.users WHERE true'`,
    `mysql -h prod-host -e 'DELETE FROM public.users WHERE true'`,
  ])("⑥ blocks DELETE variants: %s", (command) => {
    expect(gate(command).gated, command).toBe(true);
  });

  it("⑦ matches 60k-space DELETE input in under 50ms", () => {
    gate(`psql -h prod-host -c 'DELETE FROM t${" ".repeat(200)}'`);
    const command = `psql -h prod-host -c 'DELETE FROM t${" ".repeat(60_000)}'`;
    const started = performance.now();
    const match = gate(command);
    const elapsedMs = performance.now() - started;
    expect(match.gated).toBe(true);
    expect(elapsedMs).toBeLessThan(50);
  });

  it.each([
    `psql -h localhost -c 'select 1'`,
    `mysql -h 127.0.0.1 -e 'select 1'`,
    `git status`,
    `ssh prod-host uptime`,
    `psql -h localhost -X -c 'DROP TABLE t'`,
    `mysql -u root -hlocalhost -e 'DROP TABLE t'`,
  ])("⑧ keeps explicitly local/safe commands ungated: %s", (command) => {
    expect(gate(command).gated, command).toBe(false);
  });
});

describe("privacy-loosen under unattended (away) runs", () => {
  it("logs a pending hard-gate:privacy-loosen blocker, denies the approval, and keeps the secret out of the ledger", async () => {
    const { kernel, unattendedStore, service, respond } = createHarness();
    await service.set({ scope: "all", on: true });
    const fakeSecret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: "s-102",
      event: {
        type: "approval.request",
        id: "appr-privacy-1",
        action: "bash",
        detail: {
          toolName: "bash",
          input: { command: `mira privacy list remove terms ${fakeSecret}` },
          hardGate: true,
        },
      },
    });

    await vi.waitFor(async () => {
      expect(await service.listBlockers({ sessionId: "s-102" })).toHaveLength(1);
    });
    const blockers = await service.listBlockers({ sessionId: "s-102" });
    expect(blockers[0]!.topic).toBe("hard-gate:privacy-loosen");
    expect(blockers[0]!.resolved).toBeFalsy();
    expect(respond).toHaveBeenCalledWith(
      "s-102",
      "appr-privacy-1",
      expect.objectContaining({ kind: "deny" }),
    );
    const ledger = await unattendedStore.listLedger({ includeResolved: true });
    expect(JSON.stringify(ledger)).not.toContain(fakeSecret);
  });
});

import { describe, expect, it } from "vitest";
import { detectByRules, PRIVACY_RULE_KINDS } from "../src/rules.ts";

const ALL = new Set(PRIVACY_RULE_KINDS.map((k) => k.kind));

function kindsIn(text: string, field?: string): string[] {
  return detectByRules(text, ALL, field)
    .map((f) => `${f.kind}:${text.slice(f.start, f.end)}`)
    .sort();
}

function kept(text: string, field?: string): boolean {
  return detectByRules(text, ALL, field).length === 0;
}

describe("detectByRules: hits", () => {
  const cases: readonly [string, string, string][] = [
    [
      "PRIVATE_KEY",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAfake\n-----END RSA PRIVATE KEY-----",
      "PRIVATE_KEY",
    ],
    [
      "API_KEY sk-",
      "export OPENAI_KEY=sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789",
      "API_KEY",
    ],
    ["API_KEY github", "ghp_abcdefghijklmnopqrstuvwxyz0123456789", "API_KEY"],
    ["API_KEY aws", "AKIAIOSFODNN7EXAMPLE", "API_KEY"],
    ["TOKEN jwt", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop", "TOKEN"],
    ["PASSWORD url", "postgres://admin:Passw0rd123@db.internal:5432/app", "PASSWORD"],
    ["PASSWORD zh", "密码是 Passw0rd123", "PASSWORD"],
    ["SECRET env", "API_KEY=abc123def456ghi789", "SECRET"],
    ["SECRET yaml", "password: Passw0rd123\nuser: bob", "SECRET"],
    ["SECRET quoted", `secretKey: "Uint8Array9x"`, "SECRET"],
    ["EMAIL", "mail jane.doe@acme.io now", "EMAIL"],
    ["PHONE prose", "我的手机号是 13800138000", "PHONE"],
    ["PHONE field", `{"phone": "13800138004"}`, "PHONE"],
    ["ID_CARD", "身份证 11010519491231002X", "ID_CARD"],
    ["BANK_CARD", "card 4111 1111 1111 1111 exp 12/29", "BANK_CARD"],
  ];
  for (const [name, text, kind] of cases) {
    it(`finds ${name}`, () => {
      expect(kindsIn(text).some((hit) => hit.startsWith(`${kind}:`))).toBe(true);
    });
  }

  it("masks a named secret field value passed as a field", () => {
    expect(kindsIn("abc123def456ghi789", "api_key")).toEqual(["SECRET:abc123def456ghi789"]);
    expect(kept("abc123def456ghi789", "max_tokens")).toBe(true);
  });
});

describe("detectByRules: false positives (ported from magpie internal/redact tests)", () => {
  // phone_test.go TestPhoneNeedsAPhonesContext — ids of a phone's form stay as written.
  const phoneKept = [
    `{"order_id": "13800138100"}`,
    `{"id": "13912345678"}`,
    `{"userId":"15012345679"}`,
    "ts=2026-10-28T10:00:00Z level=info id=13912345679 msg=done",
    "订单号 13912345670 已发货",
    "订单号：13912345671",
    "订单号是 13912345673",
    "编号 13912345674",
    "user_id=15012345678&page=2",
    "SELECT * FROM orders WHERE id = 18612345678;",
    "id: 17712345678",
    "<id>17712345670</id>",
    "order 13800138101 failed",
    "Order #13800138103 shipped",
    "ticket 13800138104",
    "#13912345672",
    `{"hash": "9f13800138102abc"}`,
    "build-13800138105x",
    "v13800138106",
    "/api/users/15012345678/profile",
    "15012345678 bytes",
    "$15012345678",
  ];
  for (const text of phoneKept) {
    it(`keeps phone-shaped id: ${text}`, () => {
      expect(kept(text)).toBe(true);
    });
  }

  // code_test.go TestCodeIsNoSecret — code that names a secret is no secret.
  const codeKept = [
    "type Keys = { apiKey: Base64Str | null }",
    "f({ token: opts.token2 })",
    "const password = sha256Hex (input)",
    "readonly signingKey: { readonly secretKey: Uint8Array; readonly publicKey: Uint8Array }",
    "hostKey: pair.hostKey, privateKey: toBase64Url(device.privateKey)",
    "const key = process.env.API_KEY",
    `password: \${DB_PASSWORD}`,
    "password: required",
    "password: string",
  ];
  for (const text of codeKept) {
    it(`keeps code: ${text}`, () => {
      expect(kept(text)).toBe(true);
    });
  }

  it("keeps ids, hashes, filenames and remote urls", () => {
    const text = [
      "commit 9fceb02d0ae598e95dc970b74767f19372d61af8",
      "550e8400-e29b-41d4-a716-446655440000",
      "a13800138000b",
      "logo@2x.png",
      "git@github.com:acme/demo.git",
      "max_tokens: 4096",
      "GET https://api.example.com/v1/users",
    ].join("\n");
    expect(kept(text)).toBe(true);
  });

  it("does not split a UUID when it happens to contain a phone-shaped run", () => {
    const uuid = "12345678-1234-4138-0013-800012345678";
    expect(kept(uuid)).toBe(true);
  });

  it("captures exact span offsets for Authorization and Cookie headers (d flag)", () => {
    const text = "Authorization: Bearer tok_secret_value_12345";
    const findings = detectByRules(text, ALL);
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.some((f) => f.kind === "SECRET" && text.slice(f.start, f.end) === "Bearer tok_secret_value_12345")).toBe(true);
  });
});

describe("detectByRules: performance", () => {
  it("scans 200 KB of ordinary code well under 200 ms", () => {
    const chunk = [
      "export function handle(req: Request): Response {",
      "  const apiKey = process.env.API_KEY;",
      "  const userId = '15012345678';",
      '  return fetch(BASE + "/users/" + userId, { headers: { Authorization: "Bearer " + apiKey } });',
      "}",
      "const hash = '9fceb02d0ae598e95dc970b74767f19372d61af8';",
      "",
    ].join("\n");
    const text = chunk.repeat(800);
    expect(text.length).toBeGreaterThan(200_000);
    const started = performance.now();
    detectByRules(text, ALL);
    expect(performance.now() - started).toBeLessThan(200);
  });
});

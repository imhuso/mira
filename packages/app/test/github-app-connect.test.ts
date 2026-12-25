import { describe, expect, it } from "vitest";
import { buildGithubAppManifest } from "../src/github-app-connect.ts";

describe("buildGithubAppManifest", () => {
  it("requests the permissions the automation needs", () => {
    const manifest = buildGithubAppManifest("Mira tester", "http://127.0.0.1:43191");
    expect(manifest).toMatchObject({
      name: "Mira tester",
      redirect_url: "http://127.0.0.1:43191/created",
      setup_url: "http://127.0.0.1:43191/installed",
      public: false,
      // No webhooks: the App only needs read/write API access.
      hook_attributes: { active: false },
    });
    expect(manifest.default_permissions).toEqual({
      issues: "write",
      pull_requests: "write",
      contents: "write",
      metadata: "read",
      // Commit statuses and check runs are separate permissions; the merge gate
      // reads both, and without `statuses` GitHub answers 403.
      checks: "read",
      statuses: "read",
    });
  });
});

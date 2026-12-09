import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.js";

test("defaults to read-only and reads credentials from a private file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "missive-test-"));
  const file = join(dir, "token");
  try {
    await writeFile(file, "test-token\n", { mode: 0o600 });
    assert.deepEqual(await loadConfig({ MISSIVE_TOKEN_FILE: file }), { token: "test-token", enableDrafts: false, enableSend: false, enableLabels: false });
    if (process.platform !== "win32") {
      await chmod(file, 0o644);
      await assert.rejects(loadConfig({ MISSIVE_TOKEN_FILE: file }), /chmod 600/);
    }
    const config = await loadConfig({ MISSIVE_API_TOKEN: " env-token ", MISSIVE_TOKEN_FILE: file, MISSIVE_ENABLE_DRAFTS: "true" });
    assert.equal(config.token, "env-token");
    assert.equal(config.enableDrafts, true);
    assert.equal(config.enableSend, false);
    assert.equal(config.enableLabels, false);
    assert.equal((await loadConfig({ MISSIVE_API_TOKEN: "t", MISSIVE_ENABLE_LABELS: "true" })).enableLabels, true);
    const org = "11111111-1111-4111-8111-111111111111";
    const team = "22222222-2222-4222-8222-222222222222";
    const drafts = await loadConfig({ MISSIVE_API_TOKEN: "t", MISSIVE_DRAFT_ORGANIZATION: ` ${org} `, MISSIVE_DRAFT_TEAM: team });
    assert.equal(drafts.draftOrganization, org);
    assert.equal(drafts.draftTeam, team);
    await assert.rejects(loadConfig({ MISSIVE_API_TOKEN: "t", MISSIVE_DRAFT_TEAM: team }), /requires MISSIVE_DRAFT_ORGANIZATION/);
    await assert.rejects(loadConfig({ MISSIVE_API_TOKEN: "t", MISSIVE_DRAFT_ORGANIZATION: "AISB" }), /must be a Missive ID/);
  } finally { await rm(dir, { recursive: true }); }
});

test("missing or malformed credentials fail without printing their values", async () => {
  await assert.rejects(loadConfig({ MISSIVE_TOKEN_FILE: "/nonexistent/missive-test-token" }), /Set MISSIVE_API_TOKEN/);
  await assert.rejects(loadConfig({ MISSIVE_API_TOKEN: "secret with spaces" }), /single non-empty token/);
});

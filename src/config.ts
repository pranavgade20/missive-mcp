import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export async function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  let token = env.MISSIVE_API_TOKEN?.trim();
  if (!token) {
    const path = env.MISSIVE_TOKEN_FILE ?? join(homedir(), ".config", "missive-mcp", "token");
    let permissions;
    try {
      permissions = await stat(path);
    } catch {
      throw new Error("Set MISSIVE_API_TOKEN or MISSIVE_TOKEN_FILE to a file containing your Missive PAT.");
    }
    if (!permissions.isFile()) throw new Error("MISSIVE_TOKEN_FILE must point to a regular file.");
    if (process.platform !== "win32" && (permissions.mode & 0o077) !== 0) {
      throw new Error("Missive token file must be private. Run chmod 600 on MISSIVE_TOKEN_FILE.");
    }
    try {
      token = (await readFile(path, "utf8")).trim();
    } catch {
      throw new Error("Unable to read MISSIVE_TOKEN_FILE.");
    }
  }
  if (!token || /\s/.test(token)) throw new Error("Missive PAT must be a single non-empty token.");
  const draftOrganization = optionalId(env.MISSIVE_DRAFT_ORGANIZATION, "MISSIVE_DRAFT_ORGANIZATION");
  const draftTeam = optionalId(env.MISSIVE_DRAFT_TEAM, "MISSIVE_DRAFT_TEAM");
  if (draftTeam && !draftOrganization) throw new Error("MISSIVE_DRAFT_TEAM requires MISSIVE_DRAFT_ORGANIZATION.");
  return {
    token,
    enableDrafts: env.MISSIVE_ENABLE_DRAFTS === "true",
    enableSend: env.MISSIVE_ENABLE_SEND === "true",
    enableLabels: env.MISSIVE_ENABLE_LABELS === "true",
    ...(draftOrganization && { draftOrganization }),
    ...(draftTeam && { draftTeam }),
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function optionalId(value: string | undefined, name: string) {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  if (!UUID.test(trimmed)) throw new Error(`${name} must be a Missive ID (UUID).`);
  return trimmed;
}

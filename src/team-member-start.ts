import { realpathSync, statSync } from "node:fs";
import { adapterFor, type SessionBackend } from "./agent-adapter.ts";
import type { PausedMember } from "./paused-teams.ts";
import { readClaudeSessionHead, readCodexCandidates } from "./resumable.ts";
import { AGENT_SESSION_SETTINGS, type AgentSettingsCatalog } from "./session-settings.ts";
import { teamAgentChoices } from "./teams.ts";
import { parseWindowKey } from "./window-key.ts";

/**
 * What a paused team's member starts from at a resume or a fork: conch's own records for its session id, never the
 * snapshot's word, since paused-teams.json is a file any process of this user can write. The snapshot is a list of
 * session ids with hints:
 * - the session id must be in the team's membership conch wrote into the sidebar layout when it paused
 *   (team-pause.ts `recordedMember`), and the lead is restored only while the layout still names it;
 * - the conversation is the session id's own: a Claude window's id without its window, a Codex thread's id;
 * - the folder is where that conversation's record says it runs, as a single session's Resume reads it: the Claude
 *   transcript's cwd in the recorded account's folder, or Codex's thread row there. A recorded folder or conversation
 *   that disagrees is refused, never started somewhere else; a record that isn't in that backend's history is missing;
 * - the model is kept only when it is one conch offers for that backend and account, else the agent's default; the
 *   effort only when the agent takes it.
 * What an edited file can still do: leave members out, reorder those that don't lead, change their labels, pick another
 * offered model or effort, or name another signed-in account or sign-in whose own records hold the same conversation in
 * the same folder. It can't start a session that wasn't a member, another conversation, another folder, or a lead.
 */
export interface MemberLaunch {
  backend: SessionBackend;
  conversationId: string;
  cwd: string;
  accountId: string;
  signInId?: string;
  label: string;
  model?: string;
  effort?: string;
}

export interface MemberStartRecords {
  /** The recorded account's folder, or why the member can't start on it (retired, signed out, its sign-in gone). */
  account(member: PausedMember): Promise<{ configDir: string } | { error: string }>;
  /** The models conch offers for that backend in that account (provider-models.ts), when it knows them. */
  catalog(backend: SessionBackend, accountId: string): AgentSettingsCatalog | undefined;
}

/** Where a conversation's own record says it runs, in one account's folder, as the Resume list reads it. */
export function conversationFolder(backend: SessionBackend, configDir: string, conversation: string): string | undefined {
  if (backend === "codex") return readCodexCandidates({ codexHome: configDir }).candidates.find((one) => one.sessionId === conversation)?.cwd || undefined;
  const path = adapterFor("claude").findTranscript(conversation, { claudeDir: configDir });
  return path ? readClaudeSessionHead({ backend: "claude", sessionId: conversation, path, updatedAt: 0 }).session?.cwd : undefined;
}

const sameFolder = (a: string, b: string): boolean => {
  if (a === b) return true;
  try { return realpathSync(a) === realpathSync(b); } catch { return false; }
};

/**
 * `fork`: a fork's copy, labelled as the single session Fork labels one ("<label> · fork"), so the original and its copy
 * never share a name in the sidebar.
 */
export async function checkMemberStart(member: PausedMember, records: MemberStartRecords, fork = false): Promise<{ ok: true; launch: MemberLaunch } | { ok: false; error: string }> {
  const no = (error: string) => ({ ok: false as const, error });
  const conversation = parseWindowKey(member.sessionId).sessionId;
  if (member.conversationId !== undefined && member.conversationId !== conversation) return no("the recorded conversation isn't this session's");
  const accountId = member.accountId ?? "default";
  const account = await records.account(member);
  if ("error" in account) return no(account.error);
  const folder = conversationFolder(member.backend, account.configDir, conversation);
  if (!folder) return no("the conversation is missing from the recorded account");
  if (member.cwd !== undefined && !sameFolder(member.cwd, folder)) return no("the recorded folder isn't where the conversation runs");
  try { if (!statSync(folder).isDirectory()) return no("the folder is missing"); } catch { return no("the folder is missing"); }
  const catalog = records.catalog(member.backend, accountId);
  const choice = member.model ? AGENT_SESSION_SETTINGS[member.backend].modelChoice(member.model, catalog) : undefined;
  const model = choice && choice !== "default" && catalog?.models.some((one) => one.id === choice) ? choice : undefined;
  const effort = member.effort && teamAgentChoices(member.backend).efforts.includes(member.effort) ? member.effort : undefined;
  return { ok: true, launch: { backend: member.backend, conversationId: conversation, cwd: folder, accountId,
    ...(member.signInId ? { signInId: member.signInId } : {}), label: fork ? `${member.label} · fork` : member.label,
    ...(model ? { model } : {}), ...(effort ? { effort } : {}) } };
}

import { classifyInjectedUserText, unwrapPastedContent } from "./conversation.ts";
import { peerRecordText, receivedPeerMessage, type PeerMessage } from "./peer-messages.ts";
import { recordToolResult, recordValue } from "./records-sanitize.ts";
import {
  emptyRecords,
  physicalRecordKey,
  recordKey,
  type NormalizedRecords,
  type RecordItem,
  type RecordNormalizerContext,
  type RecordObject,
  type RecordResponse,
  type RecordToolCall,
  type RecordValue,
} from "./records-types.ts";

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function string(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value : undefined;
}

function timestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : undefined;
}

function visibleText(value: RecordValue | undefined): string | undefined {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return undefined;
  const parts = value.flatMap((part) => {
    const block = object(part);
    return block?.type === "text" && typeof block.text === "string" ? [block.text] : [];
  });
  return parts.length ? parts.join("\n") : undefined;
}

function claudeToolResult(value: unknown): RecordValue | undefined {
  if (!Array.isArray(value)) return recordToolResult(value);
  // MCP replies may wrap JSON output in a text block rather than the result string itself.
  return value.map((part) => {
    const block = object(part);
    if (block?.type === "text" && typeof block.text === "string") {
      const decoded = recordToolResult(block.text);
      if (typeof decoded !== "string") return decoded;
    }
    return recordToolResult(part);
  }).filter((part): part is RecordValue => part !== undefined);
}

function attemptedFiles(name: string | undefined, input: unknown): RecordToolCall["files"] {
  const args = object(input);
  if (!name || !args) return undefined;
  const operations: Record<string, string> = { Read: "read", Write: "write", Edit: "edit", MultiEdit: "edit", NotebookEdit: "edit" };
  const operation = Object.hasOwn(operations, name) ? operations[name] : undefined;
  const path = string(args.file_path) ?? string(args.notebook_path);
  return operation && path ? [{ path, operation, evidence: "attempted" }] : undefined;
}

function responseFor(
  entry: Record<string, unknown>,
  message: Record<string, unknown>,
  context: RecordNormalizerContext,
  turnId: string | undefined,
  at: number | undefined,
): RecordResponse | undefined {
  const model = string(message.model) ?? string(entry.model);
  const usage = object(message.usage);
  if (!model && !usage) return undefined;
  const nativeId = string(entry.requestId) ?? string(message.id);
  return {
    id: nativeId ? recordKey(context.sessionId, "response", nativeId) : physicalRecordKey(context, "response"),
    nativeId,
    turnId,
    provider: "anthropic",
    model,
    effort: string(message.effort) ?? string(entry.effort),
    measurement: "response",
    inputTokens: count(usage?.input_tokens),
    outputTokens: count(usage?.output_tokens),
    cachedInputTokens: count(usage?.cache_read_input_tokens),
    cacheWriteTokens: count(usage?.cache_creation_input_tokens),
    reasoningTokens: count(usage?.reasoning_tokens),
    contextTokens: count(usage?.context_tokens),
    contextWindow: count(message.context_window) ?? count(entry.contextWindow),
    at,
  };
}

/**
 * A message another agent session sent this one, from its record: Claude Code's meta turn or the queued attachment
 * it files while the session is busy (both `origin.kind: "peer"`), or text `conch message` typed in. Null for
 * anything else, a tool result included.
 */
function claudePeerRecord(entry: Record<string, unknown>, message: Record<string, unknown>): { peer: PeerMessage; body: string } | null {
  const attachment = object(entry.attachment);
  if (entry.type === "attachment" && attachment?.type === "queued_command" && object(attachment.origin)?.kind === "peer") {
    const prompt = typeof attachment.prompt === "string" ? attachment.prompt : visibleText(recordValue(attachment.prompt));
    const received = receivedPeerMessage(unwrapPastedContent(prompt ?? ""), attachment.origin);
    return received && { ...received, peer: { ...received.peer, queued: true } };
  }
  if (entry.type !== "user") return null;
  const content = message.content;
  if (Array.isArray(content) && content.some((part) => object(part)?.type === "tool_result")) return null;
  const text = typeof content === "string" ? content : visibleText(recordValue(content));
  return text ? receivedPeerMessage(unwrapPastedContent(text), entry.origin) : null;
}

/**
 * A background task's notification, which Claude Code files under the user's name: its words as the live window shows
 * them (`classifyInjectedUserText`), the summary that says whether an agent finished, failed or is waiting on its own
 * background work. Null for anything else.
 */
function claudeTaskNotice(entry: Record<string, unknown>, message: Record<string, unknown>): string | null {
  if (entry.type !== "user") return null;
  const content = message.content;
  if (Array.isArray(content) && content.some((part) => object(part)?.type === "tool_result")) return null;
  const text = typeof content === "string" ? content : visibleText(recordValue(content));
  if (!text?.trimStart().startsWith("<task-notification>")) return null;
  const material = classifyInjectedUserText(text);
  return material ? material.detail ?? material.title : null;
}

/** Normalize one complete JSONL record; never retain the source envelope in parser state. */
export function normalizeClaudeRecord(value: unknown, context: RecordNormalizerContext): NormalizedRecords {
  const out = emptyRecords();
  const entry = object(value);
  if (!entry) return out;

  if (entry.type === "custom-title") {
    const title = string(entry.customTitle) ?? string(entry.title);
    if (title) out.session = { title };
    return out;
  }

  const message = object(entry.message) ?? {};
  const compact = entry.type === "summary" || entry.isCompactSummary === true
    || (entry.type === "system" && entry.subtype === "compact_boundary");
  // Another session's message is kept although Claude Code files it as a meta turn or a queue attachment: as
  // `inter_agent`, never as a message of the user's, in the tag the apps read a sender from (peerRecordText).
  const peer = compact ? null : claudePeerRecord(entry, message);
  // A background agent's notification was stored as a message of the user's, tags and all, so history above the
  // live window showed "<task-notification>…" in his bubble where the live window shows what became of the agent
  // (2026-11-12). Stored as that line instead, and it starts no turn of his.
  const task = compact || peer ? null : claudeTaskNotice(entry, message);
  // Omitted bodies may still provide a UUID needed to follow a later visible branch.
  const omitted = !compact && !peer && ((entry.type !== "user" && entry.type !== "assistant")
    || entry.isMeta === true || message.role === "system" || message.role === "developer");

  const nativeId = string(entry.uuid);
  const parentNativeId = string(entry.parentUuid);
  const at = timestamp(entry.timestamp);
  const rootId = nativeId ? recordKey(context.sessionId, "item", nativeId) : physicalRecordKey(context, "item");
  const parentItem = parentNativeId ? context.itemForNativeId?.(parentNativeId) : undefined;
  const parentId = parentNativeId ? parentItem?.id ?? recordKey(context.sessionId, "item", parentNativeId) : undefined;
  const currentTurn = string(context.state.claudeCurrentTurnId);
  const previousNativeId = string(context.state.claudeLastNativeId);
  // An explicit, unknown parent must not borrow a different branch's most recent turn.
  const summaryLeaf = entry.type === "summary" ? string(entry.leafUuid) : undefined;
  const priorTurn = summaryLeaf ? context.turnForItem(summaryLeaf) : parentNativeId
    ? context.turnForItem(parentNativeId) ?? (parentNativeId === previousNativeId ? currentTurn : undefined)
    : !Object.hasOwn(entry, "parentUuid") ? currentTurn : undefined;
  const nativeTurnId = string(entry.turnId) ?? string(entry.turn_id);
  let turnId = nativeTurnId ? recordKey(context.sessionId, "turn", nativeTurnId) : priorTurn;
  const rawParts = typeof message.content === "string"
    ? [{ type: "text", text: message.content }]
    : Array.isArray(message.content) ? message.content : [];
  const parts = rawParts.map(object).filter((part): part is Record<string, unknown> => part !== undefined);

  const append = (id: string, item: Omit<RecordItem, "id" | "nativeId" | "parentId" | "parentNativeId" | "at">): RecordItem => {
    const stored: RecordItem = {
      id,
      nativeId, parentId, parentNativeId, at, ...item,
    };
    out.items.push(stored);
    return stored;
  };

  const cwd = string(entry.cwd);
  if (cwd && !omitted) out.session = { cwd };

  if (omitted) {
    // No body, tool arguments, usage, or instruction envelope is copied from these records.
  } else if (compact) {
    const content = recordValue(message.content);
    const metadata = object(entry.compactMetadata);
    const compactContent: RecordObject = {};
    if (typeof metadata?.trigger === "string") compactContent.trigger = metadata.trigger;
    const preTokens = count(metadata?.preTokens);
    if (preTokens !== undefined) compactContent.preTokens = preTokens;
    const leaf = string(entry.leafUuid);
    if (leaf) compactContent.leafNativeId = leaf;
    append(recordKey(rootId, "compaction"), {
      kind: "compaction", role: "system", turnId,
      text: string(entry.summary) ?? visibleText(content),
      content: compactContent,
    });
  } else {
    // A peer message starts a turn as the user's words do: the session answers it. One queued mid-turn joins that turn.
    const humanInput = (peer !== null && !peer.peer.queued) || (task === null && entry.type === "user" && parts.some((part) =>
      (part.type === "text" && typeof part.text === "string")
      || part.type === "image" || part.type === "document"));
    if (humanInput || nativeTurnId) {
      turnId = nativeTurnId ? recordKey(context.sessionId, "turn", nativeTurnId)
        : nativeId ? recordKey(context.sessionId, "turn", nativeId) : physicalRecordKey(context, "turn");
      const turnContext: RecordObject = {};
      if (cwd) turnContext.cwd = cwd;
      const permissionMode = string(entry.permissionMode);
      if (permissionMode) turnContext.permissionMode = permissionMode;
      out.turns.push({
        id: turnId, nativeId: nativeTurnId ?? nativeId,
        parentId: priorTurn !== turnId ? priorTurn : undefined,
        boundary: nativeTurnId ? "native" : "inferred",
        startedAt: humanInput ? at : undefined,
        status: humanInput ? "running" : undefined,
        context: Object.keys(turnContext).length ? turnContext : undefined,
      });
    }

    // One provider message is ONE item, however many text blocks it was written in, and
    // its id is the message's own UUID. A block is not a message: caching the first of
    // four under the message's id shows a paragraph where a page belongs, and a parent
    // pointing at "the message with this UUID" has nothing to point at when the id it
    // needs is a block index. Tool calls, results and attachments keep their own ids,
    // because each of those IS addressed on its own.
    if (peer) {
      append(rootId, { kind: "inter_agent", role: "system", turnId, text: peerRecordText(peer.peer, peer.body) });
    }
    if (task !== null) append(rootId, { kind: "material", role: "system", turnId, text: task });
    const blocks = peer || task !== null ? [] : rawParts;
    const visible = blocks.flatMap((raw) => {
      const block = object(raw);
      const text = block?.type === "text" && typeof block.text === "string"
        ? recordValue(entry.type === "user" ? unwrapPastedContent(block.text) : block.text) : undefined;
      return typeof text === "string" ? [text] : [];
    });
    let messageWritten = false;

    for (const [blockIndex, rawPart] of blocks.entries()) {
      const part = object(rawPart);
      if (!part) continue;
      if (part.type === "text" && typeof part.text === "string") {
        // Written where its first block is, so the message keeps its place among the
        // calls and attachments it was interleaved with.
        if (messageWritten || !visible.length) continue;
        messageWritten = true;
        append(rootId, {
          kind: "message", role: entry.type === "user" ? "user" : "assistant", turnId, text: visible.join("\n"),
        });
      } else if (part.type === "tool_use" && entry.type === "assistant") {
        const callNativeId = string(part.id) ?? physicalRecordKey(context, `call:${blockIndex}`);
        const name = string(part.name);
        const args = recordValue(part.input);
        const item = append(recordKey(context.sessionId, "tool_call", callNativeId), {
          kind: "tool_call", role: "assistant", turnId, content: args,
        });
        out.tools.push({
          id: recordKey(context.sessionId, "tool", callNativeId), nativeId: callNativeId,
          callItemId: item.id, name, arguments: args, status: "running", files: attemptedFiles(name, args),
        });
      } else if (part.type === "tool_result") {
        const callNativeId = string(part.tool_use_id) ?? physicalRecordKey(context, `result:${blockIndex}`);
        const result = claudeToolResult(part.content);
        const item = append(recordKey(context.sessionId, "tool_result", callNativeId), {
          kind: "tool_result", role: "tool", turnId: priorTurn ?? turnId,
          text: visibleText(result), content: result,
        });
        out.tools.push({
          id: recordKey(context.sessionId, "tool", callNativeId), nativeId: callNativeId,
          resultItemId: item.id, result, status: part.is_error === true ? "error" : "completed",
        });
      } else if (part.type === "image" || part.type === "document") {
        const content = recordValue(part);
        if (content !== undefined) append(recordKey(rootId, part.type, blockIndex), {
          kind: "material", role: entry.type === "user" ? "user" : "assistant", turnId, content,
        });
      }
    }

    if (entry.type === "assistant") {
      const response = responseFor(entry, message, context, turnId, at);
      if (response) out.responses.push(response);
      if (turnId && (message.stop_reason === "end_turn" || message.stop_reason === "stop_sequence")) {
        out.turns.push({
          id: turnId, boundary: nativeTurnId ? "native" : "inferred",
          endedAt: at, status: "completed",
        });
      }
    }
  }

  if (out.items.length === 0 && nativeId && turnId) {
    append(rootId, { kind: "context", turnId });
  }

  if (nativeId) context.state.claudeLastNativeId = nativeId;
  else delete context.state.claudeLastNativeId;
  if (turnId) context.state.claudeCurrentTurnId = turnId;
  else delete context.state.claudeCurrentTurnId;
  return out;
}

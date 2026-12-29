/**
 * Adam's a3s agent runtime.
 *
 * This is custom agent code living next to the Dockerfile. It embeds Pi via
 * the TypeScript SDK and speaks the a3s runtime protocol: one JSON request
 * file in argv[1], normalized JSONL events on stdout, diagnostics on stderr.
 *
 * See /app/a3s/docs/orchestrator.md (Agent runtime protocol) for the contract.
 */
import fs from "node:fs";
import path from "node:path";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  getAgentDir,
  SessionManager,
  type AgentSession,
  type AgentSessionEvent,
} from "@earendil-works/pi-coding-agent";

type RuntimeRequest = {
  protocolVersion?: number;
  sessionId: string;
  messageId: string;
  message: string;
  sessionTitle?: string;
  agentId?: string;
  agentName?: string;
  systemPromptFile?: string;
  sessionDir?: string;
  cwd?: string;
};

type RuntimeState = {
  hasError: boolean;
  lastError: string;
};

type ContentResult = { text: string; thinking: string };

function emit(event: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(event) + "\n");
}

function logLine(...parts: unknown[]): void {
  process.stderr.write(parts.map(String).join(" ") + "\n");
}

// stdout is reserved for the JSONL protocol. Route console logging to stderr
// so extensions and Pi diagnostics cannot corrupt the stream.
console.log = (...args: unknown[]) => logLine(...args);
console.info = (...args: unknown[]) => logLine(...args);
console.warn = (...args: unknown[]) => logLine(...args);
console.debug = (...args: unknown[]) => logLine(...args);

function extractContent(content: unknown): ContentResult {
  if (typeof content === "string") return { text: content, thinking: "" };
  if (Array.isArray(content)) {
    const texts: string[] = [];
    const thoughts: string[] = [];
    for (const raw of content) {
      if (!raw || typeof raw !== "object") continue;
      const block = raw as Record<string, unknown>;
      const type = String(block.type || "");
      if (type === "text" || type === "output_text") {
        if (typeof block.text === "string" && block.text) texts.push(block.text);
      } else if (type === "thinking" || type === "reasoning") {
        let value = typeof block.thinking === "string" ? block.thinking : "";
        if (!value && typeof block.text === "string") value = block.text;
        if (value) thoughts.push(value);
      }
    }
    return { text: texts.join("\n"), thinking: thoughts.join("\n") };
  }
  return { text: "", thinking: "" };
}

function extractToolResult(result: unknown): string {
  if (result === null || result === undefined) return "";
  if (typeof result === "string") return result;
  if (typeof result === "object") {
    const obj = result as Record<string, unknown>;
    if (obj.content !== undefined) {
      const { text } = extractContent(obj.content);
      if (text) return text;
    }
    if (typeof obj.text === "string") return obj.text;
    if (typeof obj.output === "string") return obj.output;
  }
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}

function handleEvent(event: AgentSessionEvent, state: RuntimeState): void {
  const ev = event as any;
  switch (ev.type) {
    case "message_update": {
      const update = ev.assistantMessageEvent;
      if (!update) return;
      if (update.type === "text_delta" && update.delta) {
        emit({ type: "delta", kind: "text", text: update.delta });
      } else if (update.type === "thinking_delta" && update.delta) {
        emit({ type: "delta", kind: "thinking", text: update.delta });
      }
      return;
    }
    case "message_end": {
      const msg = ev.message;
      if (!msg || msg.role !== "assistant") return;
      const content = extractContent(msg.content);
      if (content.thinking) emit({ type: "thinking", text: content.thinking });
      if (content.text) emit({ type: "assistant", text: content.text });
      if (msg.stopReason === "error") {
        const message = typeof msg.errorMessage === "string" && msg.errorMessage
          ? msg.errorMessage
          : "provider error";
        state.hasError = true;
        state.lastError = message;
        emit({ type: "error", text: message });
      }
      return;
    }
    case "tool_execution_start": {
      emit({
        type: "tool_start",
        toolName: ev.toolName,
        toolCallId: ev.toolCallId,
        args: ev.args,
      });
      return;
    }
    case "tool_execution_end": {
      emit({
        type: "tool_result",
        toolName: ev.toolName,
        toolCallId: ev.toolCallId,
        result: extractToolResult(ev.result),
        isError: !!ev.isError,
        durationMs: typeof ev.durationMs === "number" ? Math.round(ev.durationMs) : 0,
      });
      return;
    }
    case "auto_retry_start": {
      emit({
        type: "status",
        text: `Retrying provider request (${ev.attempt}/${ev.maxAttempts}): ${ev.errorMessage || "provider error"}`,
      });
      return;
    }
    case "auto_retry_end": {
      if (!ev.success) {
        const message = ev.finalError || "provider retry failed";
        state.hasError = true;
        state.lastError = message;
        emit({ type: "error", text: message });
      }
      return;
    }
    case "compaction_start": {
      emit({ type: "status", text: `Compacting session context (${ev.reason})` });
      return;
    }
    case "compaction_end": {
      if (ev.errorMessage) {
        state.hasError = true;
        state.lastError = String(ev.errorMessage);
        emit({ type: "error", text: state.lastError });
      }
      return;
    }
    case "extension_error": {
      emit({ type: "log", text: `extension error: ${ev.error}` });
      return;
    }
    case "agent_start":
    case "agent_end":
    case "agent_settled":
    case "turn_start":
    case "turn_end":
    case "message_start":
    case "queue_update":
    case "session_info_changed":
    case "thinking_level_changed":
    case "entry_appended":
    case "bash_execution_update":
      return;
    default: {
      if (ev.errorMessage) emit({ type: "log", text: String(ev.errorMessage) });
      return;
    }
  }
}

function readRequest(): RuntimeRequest {
  const requestPath = process.argv[2] || process.env.A3S_REQUEST_FILE || "";
  if (!requestPath) throw new Error("missing runtime request file (argv[1] or A3S_REQUEST_FILE)");
  const raw = fs.readFileSync(requestPath, "utf8");
  const parsed = JSON.parse(raw) as RuntimeRequest;
  if (!parsed.sessionId) throw new Error("runtime request is missing sessionId");
  if (!parsed.message) throw new Error("runtime request is missing message");
  return parsed;
}

function openSessionManager(cwd: string, sessionDir: string): SessionManager {
  fs.mkdirSync(sessionDir, { recursive: true });
  const pointerPath = path.join(sessionDir, "pi-session.txt");
  try {
    const saved = fs.readFileSync(pointerPath, "utf8").trim();
    if (saved && fs.existsSync(saved)) {
      return SessionManager.open(saved, sessionDir, cwd);
    }
  } catch {
    // First turn of a new session; create a fresh persisted session below.
  }
  return SessionManager.create(cwd, sessionDir);
}

function clampDelta(after: number, before: number): number {
  const delta = Number(after || 0) - Number(before || 0);
  return Number.isFinite(delta) && delta > 0 ? delta : 0;
}

async function main(): Promise<void> {
  const req = readRequest();
  const cwd = req.cwd || process.env.A3S_WORKSPACE || "/workspace";
  const sessionDir = req.sessionDir || path.join(cwd, ".a3s", "sessions", req.sessionId);
  const systemPrompt = req.systemPromptFile && fs.existsSync(req.systemPromptFile)
    ? fs.readFileSync(req.systemPromptFile, "utf8").trim()
    : "";

  let session: AgentSession | undefined;
  let unsubscribe: (() => void) | undefined;
  let aborting = false;
  const abort = () => {
    if (aborting) return;
    aborting = true;
    void session?.abort().catch(() => {});
  };
  process.on("SIGTERM", abort);
  process.on("SIGINT", abort);

  const state: RuntimeState = { hasError: false, lastError: "" };
  try {
    const services = await createAgentSessionServices({
      cwd,
      agentDir: getAgentDir(),
      resourceLoaderOptions: {
        packageCommandOutput: "capture",
        appendSystemPromptOverride: (base: string[]) => (systemPrompt ? [...base, systemPrompt] : base),
      },
    });
    for (const diagnostic of services.diagnostics) {
      emit({ type: "log", text: diagnostic.message });
    }

    const sessionManager = openSessionManager(cwd, sessionDir);
    const created = await createAgentSessionFromServices({ services, sessionManager });
    session = created.session;
    if (created.modelFallbackMessage) {
      emit({ type: "log", text: created.modelFallbackMessage });
    }
    await session.bindExtensions({});
    unsubscribe = session.subscribe((event) => handleEvent(event, state));

    const before = session.getSessionStats();
    let promptError: unknown = null;
    try {
      await session.prompt(req.message);
    } catch (error) {
      promptError = error;
    }

    const after = session.getSessionStats();
    const usage = {
      input: clampDelta(after.tokens.input, before.tokens.input),
      output: clampDelta(after.tokens.output, before.tokens.output),
      cacheRead: clampDelta(after.tokens.cacheRead, before.tokens.cacheRead),
      cacheWrite: clampDelta(after.tokens.cacheWrite, before.tokens.cacheWrite),
      totalTokens: clampDelta(after.tokens.total, before.tokens.total),
      cost: Math.max(0, Number(after.cost || 0) - Number(before.cost || 0)),
    };
    if (!usage.totalTokens) {
      usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
    }
    emit({ type: "usage", usage });

    const sessionFile = session.sessionFile;
    if (sessionFile) {
      fs.writeFileSync(path.join(sessionDir, "pi-session.txt"), sessionFile + "\n", { mode: 0o600 });
    }

    if (promptError) {
      const message = promptError instanceof Error ? promptError.message : String(promptError);
      if (!state.hasError) {
        state.hasError = true;
        state.lastError = message;
        emit({ type: "error", text: message });
      }
    }
    if (state.hasError) process.exitCode = 1;
  } finally {
    if (unsubscribe) unsubscribe();
    if (session) session.dispose();
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  emit({ type: "error", text: message });
  logLine(message);
  process.exitCode = 1;
});

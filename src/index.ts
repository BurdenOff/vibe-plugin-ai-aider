/**
 * vibe-plugin-aider
 *
 * Aider AI agent provider for VibeControls Agent.
 * CLI-only provider — spawns the CLI binary for prompt execution.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Elysia } from "elysia";
import {
  installBinary,
  type BinaryDownload,
  type ToolPlatform,
} from "@vibecontrols/plugin-sdk/install";
import {
  clearVersionCache,
  cliFailureMessage,
  cliVersion,
  hostEnv,
  prereqInstallResult,
  resolveCli,
  runCliPrompt,
  withPrivatePromptFile,
  type CliErrorHint,
  type InstallOutcome,
  type VendorCliEnv,
} from "./vendor-cli.js";
import type {
  HostServices,
  VibePlugin,
  ProfileContext,
} from "@vibecontrols/plugin-sdk";
import {
  ProviderRegistry,
  TelemetryEmitter,
  createLifecycleHooks,
} from "@vibecontrols/plugin-sdk";

// ── AI Provider Contract Types ──────────────────────────────────────────
// (provider-specific contract — kept inline; not part of the SDK surface)

type ProviderMode = "sdk" | "cli";

type AISessionStatus =
  "active" | "idle" | "processing" | "error" | "terminated";
type AILogType =
  "input" | "output" | "thinking" | "event" | "error" | "metadata";

export type PermissionMode = "plan" | "acceptEdits" | "fullAuto";

export const CLI_SUPPORTED_PERMISSION_MODES: readonly PermissionMode[] = [
  "plan",
  "acceptEdits",
  "fullAuto",
];

interface AIProviderCapabilities {
  streaming: boolean;
  vision: boolean;
  fileAttachments: boolean;
  toolUse: boolean;
  mcpSupport: boolean;
  voiceMode: boolean;
  cancelSupport: boolean;
  modelListing: boolean;
  supportedPermissionModes?: PermissionMode[];
}

interface AISessionConfig {
  name: string;
  agentType: string;
  model?: string;
  maxTokens?: number;
  temperature?: number;
  systemPrompt?: string;
  workingDirectory?: string;
  /** Autonomy level for CLI mode. */
  permissionMode?: PermissionMode;
  providerConfig?: Record<string, unknown>;
}

interface AISession {
  id: string;
  name: string;
  status: AISessionStatus;
  agentType: string;
  provider: string;
  config: AISessionConfig;
  stats: AIUsageStats;
  createdAt: string;
  updatedAt: string;
}

interface AIContext {
  id: string;
  type: string;
  content: string;
  metadata?: Record<string, unknown>;
}
interface AIResponse {
  content: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
  metadata?: Record<string, unknown>;
}
interface AIStreamChunk {
  type: "text" | "thinking" | "error" | "done";
  content: string;
  tokensUsed?: number;
}
interface AILog {
  id: string;
  sessionId: string;
  type: AILogType;
  content: string;
  tokenCount?: number;
  model?: string;
  durationMs?: number;
  createdAt: string;
}
interface AILogFilter {
  types?: AILogType[];
  startDate?: string;
  endDate?: string;
  search?: string;
  limit?: number;
  offset?: number;
}
interface AIUsageStats {
  inputTokens: number;
  outputTokens: number;
  requestCount: number;
  estimatedCostUsd: number;
}

interface AIAgentProvider {
  readonly name: string;
  createSession(config: AISessionConfig): Promise<AISession>;
  sendPrompt(
    sessionId: string,
    prompt: string,
    context?: AIContext[],
  ): Promise<AIResponse>;
  streamPrompt?(
    sessionId: string,
    prompt: string,
    context?: AIContext[],
    onChunk?: (chunk: AIStreamChunk) => void,
  ): Promise<AIResponse>;
  getSessionLogs(sessionId: string, filter?: AILogFilter): Promise<AILog[]>;
  getUsageStats(sessionId: string): Promise<AIUsageStats>;
  configureSession(
    sessionId: string,
    config: Partial<AISessionConfig>,
  ): Promise<void>;
  destroySession(sessionId: string): Promise<void>;
  listSessions(): Promise<AISession[]>;
  getSessionStatus(sessionId: string): Promise<AISessionStatus>;
  healthCheck(): Promise<{ ok: boolean; message?: string }>;
  getCapabilities?(): AIProviderCapabilities;
  getMode?(): ProviderMode;
  setMode?(_mode: ProviderMode): void;
  getSupportedPermissionModes?(mode?: ProviderMode): PermissionMode[];
}

interface LogIngester {
  append(input: {
    sessionId: string;
    type: AILogType;
    content: string;
    tokenCount?: number;
    model?: string;
    durationMs?: number;
  }): unknown;
}

// ── Provider Implementation ──────────────────────────────────────────────

const PROVIDER_NAME = "aider";
const CLI_COMMAND = "aider";
/**
 * Resolve CLI binary path with platform-correct extension.
 * On Windows, Bun.spawn calls CreateProcess directly (no PATHEXT), so a bare
 * name won't find `name.exe`/`name.cmd`. Bun.which searches PATH like the shell.
 */
function platformExeName(base: string): string {
  return process.platform === "win32" ? `${base}.exe` : base;
}

/**
 * Resolved on every use, not once at load: a CLI installed by
 * `/prereqs/install` (often into `~/.bun/bin`, which may not be on the
 * agent's PATH) is found without a restart (BOFF-33913).
 */
function cliBin(): string {
  return resolveCli(CLI_COMMAND) ?? platformExeName(CLI_COMMAND);
}

const DISPLAY = "Aider";
const API_PREFIX = `/api/ai-${PROVIDER_NAME}`;
const SUPPORTED_MODES: ProviderMode[] = ["cli"];
// aider is a Python tool, installed through pipx or uv (see installCli).
const CLI_INSTALL_KIND = "pip" as const;

interface ManagedSession {
  id: string;
  config: AISessionConfig;
  status: AISessionStatus;
  stats: AIUsageStats;
  createdAt: string;
  updatedAt: string;
}

class ProviderImpl implements AIAgentProvider {
  readonly name = PROVIDER_NAME;
  private sessions = new Map<string, ManagedSession>();
  private logIngester: LogIngester | null = null;

  setHostServices(hs: HostServices) {
    const registry = new ProviderRegistry(hs);
    this.logIngester =
      registry.getProvider<LogIngester>("ai", "log-ingester") ?? null;
  }

  dispose(): void {
    this.sessions.clear();
    this.logIngester = null;
  }

  async createSession(config: AISessionConfig): Promise<AISession> {
    if (
      config.permissionMode !== undefined &&
      !(CLI_SUPPORTED_PERMISSION_MODES as readonly string[]).includes(
        config.permissionMode,
      )
    ) {
      throw new Error(
        `Aider does not support permissionMode '${String(config.permissionMode)}'. Supported CLI modes: ${CLI_SUPPORTED_PERMISSION_MODES.join(", ")}.`,
      );
    }
    const id =
      (config.providerConfig?.["sessionId"] as string) || crypto.randomUUID();
    const now = new Date().toISOString();
    const existing = this.sessions.get(id);
    if (existing) {
      existing.status = "active";
      existing.updatedAt = now;
      return {
        id,
        name: existing.config.name,
        status: "active",
        agentType: existing.config.agentType,
        provider: PROVIDER_NAME,
        config: existing.config,
        stats: existing.stats,
        createdAt: existing.createdAt,
        updatedAt: now,
      };
    }
    const session: ManagedSession = {
      id,
      config,
      status: "active",
      stats: {
        inputTokens: 0,
        outputTokens: 0,
        requestCount: 0,
        estimatedCostUsd: 0,
      },
      createdAt: now,
      updatedAt: now,
    };
    this.sessions.set(id, session);
    return {
      id,
      name: config.name,
      status: "active",
      agentType: config.agentType,
      provider: PROVIDER_NAME,
      config,
      stats: session.stats,
      createdAt: now,
      updatedAt: now,
    };
  }

  async sendPrompt(
    sessionId: string,
    prompt: string,
    context?: AIContext[],
  ): Promise<AIResponse> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    if (session.status === "terminated")
      throw new Error("Session is terminated");
    session.status = "processing";
    session.updatedAt = new Date().toISOString();
    const startTime = Date.now();

    let fullPrompt = prompt;
    if (context?.length) {
      fullPrompt =
        prompt +
        "\n\n" +
        context
          .map((c) => `--- Context (${c.type}): ---\n${c.content}`)
          .join("\n\n");
    }

    this.logIngester?.append({ sessionId, type: "input", content: prompt });

    try {
      if (!aiderCredentialSource(session.config))
        throw new Error(
          `${DISPLAY} has no model to use. Next step: ${NO_MODEL_STEP}`,
        );
      const result = await withPrivatePromptFile(fullPrompt, (promptFile) =>
        runCliPrompt([cliBin(), ...CLI_ARGS_FN(session.config, promptFile)], {
          cwd: session.config.workingDirectory || process.cwd(),
          timeoutMs: PROMPT_TIMEOUT_MS,
          // aider offers to open sign-in and help pages in a browser and
          // answers its own question with "yes" when nobody is there; a
          // no-op BROWSER keeps an agent run from opening desktop windows.
          env: { ...process.env, BROWSER: "true" },
        }),
      );
      const { stdout, stderr, exitCode } = result;
      const durationMs = Date.now() - startTime;

      // A non-zero exit is an error even when the CLI printed something:
      // sign-in and setup failures used to come back as the model's answer.
      if (
        exitCode !== 0 ||
        result.timedOut ||
        aiderOutputFailed(`${stdout}\n${stderr}`)
      )
        throw new Error(
          cliFailureMessage(
            DISPLAY,
            result,
            CLI_ERROR_HINTS,
            PROMPT_TIMEOUT_MS,
          ),
        );
      const content = stdout.trim() || stderr.trim();
      const inputTokens = Math.ceil(fullPrompt.length / 4);
      const outputTokens = Math.ceil(content.length / 4);
      session.stats.inputTokens += inputTokens;
      session.stats.outputTokens += outputTokens;
      session.stats.requestCount += 1;
      session.status = "active";
      session.updatedAt = new Date().toISOString();
      this.logIngester?.append({
        sessionId,
        type: "output",
        content,
        tokenCount: outputTokens,
        model: "default",
        durationMs,
      });
      return {
        content,
        model: "default",
        inputTokens,
        outputTokens,
        durationMs,
        metadata: { exitCode, provider: PROVIDER_NAME, mode: "cli" },
      };
    } catch (err) {
      session.status = "error";
      session.updatedAt = new Date().toISOString();
      const errorMsg = err instanceof Error ? err.message : "Unknown error";
      this.logIngester?.append({ sessionId, type: "error", content: errorMsg });
      throw err;
    }
  }

  async getSessionLogs(
    _sessionId: string,
    _filter?: AILogFilter,
  ): Promise<AILog[]> {
    return [];
  }
  async getUsageStats(sessionId: string): Promise<AIUsageStats> {
    return (
      this.sessions.get(sessionId)?.stats ?? {
        inputTokens: 0,
        outputTokens: 0,
        requestCount: 0,
        estimatedCostUsd: 0,
      }
    );
  }
  async configureSession(
    sessionId: string,
    config: Partial<AISessionConfig>,
  ): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (s) {
      if (
        config.permissionMode !== undefined &&
        !(CLI_SUPPORTED_PERMISSION_MODES as readonly string[]).includes(
          config.permissionMode,
        )
      ) {
        throw new Error(
          `Aider does not support permissionMode '${String(config.permissionMode)}'. Supported CLI modes: ${CLI_SUPPORTED_PERMISSION_MODES.join(", ")}.`,
        );
      }
      Object.assign(s.config, config);
      s.updatedAt = new Date().toISOString();
    }
  }
  async destroySession(sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (s) {
      s.status = "terminated";
      s.updatedAt = new Date().toISOString();
    }
  }
  async listSessions(): Promise<AISession[]> {
    return Array.from(this.sessions.values()).map((s) => ({
      id: s.id,
      name: s.config.name,
      status: s.status,
      agentType: s.config.agentType,
      provider: PROVIDER_NAME,
      config: s.config,
      stats: s.stats,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    }));
  }
  async getSessionStatus(sessionId: string): Promise<AISessionStatus> {
    return this.sessions.get(sessionId)?.status ?? "terminated";
  }

  async healthCheck(): Promise<{ ok: boolean; message?: string }> {
    const r = await providerReadiness();
    return { ok: r.ready, message: r.message };
  }

  getCapabilities(): AIProviderCapabilities {
    return {
      streaming: false,
      vision: false,
      fileAttachments: false,
      toolUse: false,
      mcpSupport: false,
      voiceMode: false,
      cancelSupport: true,
      modelListing: false,
      supportedPermissionModes: this.getSupportedPermissionModes(),
    };
  }
  getSupportedModes(): ProviderMode[] {
    return [...SUPPORTED_MODES];
  }
  getSupportedPermissionModes(mode?: ProviderMode): PermissionMode[] {
    const targetMode = mode ?? this.getMode();
    return targetMode === "cli" ? [...CLI_SUPPORTED_PERMISSION_MODES] : [];
  }
  getDisplayName(): string {
    return DISPLAY;
  }
  getPrereqApiPrefix(): string {
    return API_PREFIX;
  }
  async getReadiness() {
    return providerReadiness();
  }
  getMode(): ProviderMode {
    return "cli";
  }
  setMode(mode: ProviderMode) {
    if (mode !== "cli") throw new Error(`${DISPLAY} only supports CLI mode`);
  }
}

// ── CLI Args Builder ─────────────────────────────────────────────────────

/**
 * Map the provider-agnostic permission mode to Aider flags.
 * Aider autonomy is coarse: `--yes-always` (auto-confirm everything) vs the
 * interactive default. `plan` uses architect/ask mode (`--chat-mode ask`) so
 * nothing is applied. Unknown/undefined → safe default (acceptEdits, which
 * lets aider apply edits but not blanket-confirm shell). CLI-version-dependent.
 */
export function permissionFlags(mode: PermissionMode | undefined): string[] {
  switch (mode) {
    case "plan":
      return ["--chat-mode", "ask"];
    case "fullAuto":
      return ["--yes-always"];
    case "acceptEdits":
    default:
      return [];
  }
}

/** Flags that keep a one-shot run headless (no update check, no TTY UI). */
const HEADLESS_FLAGS = [
  "--no-check-update",
  "--no-show-model-warnings",
  "--no-pretty",
  "--no-fancy-input",
  // Per run only: --analytics-disable would switch analytics off for good
  // in the user's aider settings.
  "--no-analytics",
];

/**
 * aider exits 0 even when the model call fails (for example
 * "litellm.AuthenticationError"), so its output is checked as well.
 */
export function aiderOutputFailed(output: string): boolean {
  // Only litellm's own error lines (aider prints "litellm.<Name>Error: ..."),
  // so an answer that merely mentions an error class is not a failure.
  return /^\s*litellm\.\w*(Error|Exception)\b/m.test(output);
}

/**
 * One headless aider run. The prompt is read from `promptFile` (see
 * withPrivatePromptFile), never given on the command line, where every
 * local user could read it in the process list (BOFF-36880); aider reads a
 * message from a file but not from stdin.
 */
export function CLI_ARGS_FN(
  config: AISessionConfig,
  promptFile: string,
): string[] {
  return [
    "--message-file",
    promptFile,
    ...HEADLESS_FLAGS,
    ...(config.model ? ["--model", config.model] : []),
    ...permissionFlags(config.permissionMode),
  ];
}

/** API key variables aider reads for its model providers. */
const AIDER_KEY_VARS = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "GEMINI_API_KEY",
  "DEEPSEEK_API_KEY",
  "GROQ_API_KEY",
  "MISTRAL_API_KEY",
  "XAI_API_KEY",
  "COHERE_API_KEY",
  "AZURE_API_KEY",
  "AIDER_MODEL",
  "AIDER_OPENAI_API_KEY",
  "AIDER_ANTHROPIC_API_KEY",
];

/** `.aider.conf.yml` entries that give aider a model or a key. */
const CONF_MODEL_ENTRY = /^(?:model|[a-z-]*api-key)[ \t]*:[ \t]*\S/m;

/** A `.env` line that sets one of the model key variables to a value. */
function envFileSetsKey(text: string): boolean {
  return text.split(/\r?\n/).some((line) => {
    const m = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (!m || !AIDER_KEY_VARS.includes(m[1] ?? "")) return false;
    const value = (m[2] ?? "").replace(/\s+#.*$/, "").trim();
    return value !== "" && value !== '""' && value !== "''";
  });
}

/**
 * Where aider will find a model to use, or null. Without one aider starts a
 * browser sign-in to OpenRouter and waits for it, which hung prompts past
 * 90 s (BOFF-33913); the provider fails at once instead. A config file
 * counts only when it really names a model or a key: an unrelated `.env`
 * in the project would otherwise send the prompt back to that wait.
 */
export function aiderCredentialSource(
  config: AISessionConfig,
  host: VendorCliEnv = hostEnv(),
  cwd: string = config.workingDirectory || process.cwd(),
): string | null {
  if (config.model) return `model ${config.model}`;
  const key = AIDER_KEY_VARS.find((name) => Boolean(host.env[name]));
  if (key) return key;
  for (const dir of [cwd, host.home]) {
    const conf = join(dir, ".aider.conf.yml");
    const confText = host.readText?.(conf) ?? null;
    if (confText && CONF_MODEL_ENTRY.test(confText)) return conf;
    const env = join(dir, ".env");
    const envText = host.readText?.(env) ?? null;
    if (envText && envFileSetsKey(envText)) return env;
  }
  return null;
}

const NO_MODEL_STEP =
  "Give the agent a model API key (for example ANTHROPIC_API_KEY, OPENAI_API_KEY or OPENROUTER_API_KEY), choose a model in the session, or set model: or an API key in .aider.conf.yml, or one of those keys in the project's .env. Without one aider opens a browser sign-in to OpenRouter and waits.";

/** Longest a one-shot prompt may run before it is stopped. */
const PROMPT_TIMEOUT_MS = 300_000;

/** Known failure causes and what the user should do (BOFF-33913). */
const CLI_ERROR_HINTS: CliErrorHint[] = [
  {
    match: /api key|authenticat|unauthori[sz]ed|\b401\b/i,
    nextStep:
      "Check the API key for the model aider uses (set it for the agent or in .aider.conf.yml).",
  },
  {
    match: /not a git repo|git repo/i,
    nextStep:
      "Run aider in a git repository: set the session's working directory to one, or run `git init` there.",
  },
  {
    match: /could not be started|not found in \$PATH|ENOENT/i,
    nextStep: `Install it with \`vibe ai install ${PROVIDER_NAME}\` (or Plugins > ${DISPLAY} > Prerequisites).`,
  },
];

/** How to install the CLI by hand. */
const INSTALL_HINT =
  "pipx install aider-chat   (or: uv tool install --python 3.12 aider-chat)";

// ── Plugin Export ────────────────────────────────────────────────────────

/**
 * `aider --version` loads the whole Python app and takes 5 s or more, so the
 * check gets a longer timeout; `cliVersion` caches the answer per binary.
 */
const VERSION_TIMEOUT_MS = 45_000;

export async function aiderVersion(
  host: VendorCliEnv = hostEnv(),
): Promise<string | null> {
  const version = await cliVersion(
    CLI_COMMAND,
    host,
    ["--version"],
    VERSION_TIMEOUT_MS,
  );
  return version?.replace(/^aider\s+/i, "").trim() || null;
}

function getCliVersion(): Promise<string | null> {
  return aiderVersion();
}

/**
 * Install/readiness state for the provider picker and `vibe ai list`
 * (BOFF-33913). Only checks the CLI; sign-in problems surface as errors with
 * the next step when a prompt is sent.
 */
export async function providerReadiness(
  host: VendorCliEnv = hostEnv(),
): Promise<{
  installed: boolean;
  ready: boolean;
  version?: string;
  message: string;
  nextStep?: string;
}> {
  const bin = resolveCli(CLI_COMMAND, host);
  if (!bin) {
    return {
      installed: false,
      ready: false,
      message: `${DISPLAY} CLI (${CLI_COMMAND}) not found on PATH or in ~/.bun/bin.`,
      nextStep: `Run \`vibe ai install ${PROVIDER_NAME}\` (or Plugins > ${DISPLAY} > Prerequisites). By hand: ${INSTALL_HINT}`,
    };
  }
  const version = await aiderVersion(host);
  if (!version) {
    return {
      installed: true,
      ready: false,
      message: `${DISPLAY} is installed at ${bin} but \`${CLI_COMMAND} --version\` failed.`,
      nextStep:
        "Reinstall it with `vibe ai install aider` (it installs aider through pipx or uv with its own Python).",
    };
  }
  if (
    !aiderCredentialSource(
      { name: "readiness", agentType: PROVIDER_NAME },
      host,
    )
  ) {
    return {
      installed: true,
      ready: false,
      version,
      message: `${DISPLAY} ${version} is installed but has no model API key.`,
      nextStep: NO_MODEL_STEP,
    };
  }
  return {
    installed: true,
    ready: true,
    version,
    message: `${DISPLAY} ${version}`,
  };
}

const UV_RELEASE = "https://github.com/astral-sh/uv/releases/latest/download";

/** uv release archives; uv brings its own Python, so no system Python is needed. */
export const UV_DOWNLOADS: Partial<Record<ToolPlatform, BinaryDownload>> = {
  "linux-x64": {
    url: `${UV_RELEASE}/uv-x86_64-unknown-linux-gnu.tar.gz`,
    binaryWithinArchive: "uv-x86_64-unknown-linux-gnu/uv",
  },
  "linux-arm64": {
    url: `${UV_RELEASE}/uv-aarch64-unknown-linux-gnu.tar.gz`,
    binaryWithinArchive: "uv-aarch64-unknown-linux-gnu/uv",
  },
  "darwin-x64": {
    url: `${UV_RELEASE}/uv-x86_64-apple-darwin.tar.gz`,
    binaryWithinArchive: "uv-x86_64-apple-darwin/uv",
  },
  "darwin-arm64": {
    url: `${UV_RELEASE}/uv-aarch64-apple-darwin.tar.gz`,
    binaryWithinArchive: "uv-aarch64-apple-darwin/uv",
  },
  "win32-x64": {
    url: `${UV_RELEASE}/uv-x86_64-pc-windows-msvc.zip`,
    binaryWithinArchive: "uv.exe",
  },
  "win32-arm64": {
    url: `${UV_RELEASE}/uv-aarch64-pc-windows-msvc.zip`,
    binaryWithinArchive: "uv.exe",
  },
};

function lastLines(text: string): string {
  return text.trim().split("\n").slice(-4).join("\n").trim();
}

/**
 * Install aider without system pip (Ubuntu 24.04's python3 has no pip, and
 * Windows may only have the Store alias): pipx when present, else uv (found
 * on PATH or downloaded into the plugin SDK tools cache), which installs its
 * own Python 3.12 (BOFF-33913).
 */
export async function installCli(
  host: VendorCliEnv = hostEnv(),
  fetchUv: () => Promise<string> = () =>
    installBinary({ name: "uv", downloads: UV_DOWNLOADS }),
): Promise<InstallOutcome> {
  const failures: string[] = [];
  const pipx = resolveCli("pipx", host);
  if (pipx) {
    const res = await host.run([pipx, "install", "aider-chat"], {
      timeoutMs: 600_000,
    });
    if (res.exitCode === 0) {
      clearVersionCache();
      return {
        ok: true,
        message: "pipx install aider-chat",
        manual: INSTALL_HINT,
      };
    }
    failures.push(
      `pipx: ${lastLines(res.stderr || res.stdout) || `exit ${res.exitCode}`}`,
    );
  }
  let uv = resolveCli("uv", host);
  if (!uv) {
    try {
      uv = await fetchUv();
    } catch (err) {
      failures.push(
        `uv download: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (uv) {
    const res = await host.run(
      [uv, "tool", "install", "--python", "3.12", "aider-chat"],
      {
        timeoutMs: 600_000,
      },
    );
    if (res.exitCode === 0) {
      clearVersionCache();
      return {
        ok: true,
        message: "uv tool install aider-chat",
        manual: INSTALL_HINT,
      };
    }
    failures.push(
      `uv: ${lastLines(res.stderr || res.stdout) || `exit ${res.exitCode}`}`,
    );
  }
  return {
    ok: false,
    message: `Installing aider failed. ${failures.join(" | ")}`,
    manual: INSTALL_HINT,
  };
}

export function createPrereqsRoutes(
  install: () => InstallOutcome | Promise<InstallOutcome> = installCli,
  version: () => string | null | Promise<string | null> = getCliVersion,
) {
  return new Elysia({ prefix: "/prereqs" })
    .get("/status", async () => {
      const found = await version();
      return {
        satisfied: Boolean(found),
        missing: found
          ? []
          : [
              {
                name: CLI_COMMAND,
                kind: CLI_INSTALL_KIND,
                requiresSudo: false,
                description: `${DISPLAY} CLI. By hand: ${INSTALL_HINT}`,
              },
            ],
      };
    })
    .post("/install", async () => {
      if (await version())
        return prereqInstallResult(CLI_COMMAND, { ok: true, message: "" });
      const outcome = await install();
      if (outcome.ok && !(await version())) {
        return prereqInstallResult(CLI_COMMAND, {
          ok: false,
          message: `${outcome.message} finished, but the ${CLI_COMMAND} command is still not found.`,
          manual:
            "add the folder it was installed to (for Bun: ~/.bun/bin) to PATH, then restart the agent with `vibe restart`",
        });
      }
      return prereqInstallResult(CLI_COMMAND, outcome);
    });
}

const PLUGIN_NAME = PROVIDER_NAME;
function readPackageVersion(): string {
  try {
    const pkgPath = new URL("../package.json", import.meta.url);
    const parsed = JSON.parse(readFileSync(pkgPath, "utf-8")) as {
      version?: unknown;
    };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    /* fallback below if package.json is unavailable */
  }
  return "0.0.0";
}

const PLUGIN_VERSION = readPackageVersion();

type AiderVibePlugin = VibePlugin & {
  providers?: { ai?: AIAgentProvider };
};

export const createPlugin = (_ctx: ProfileContext): AiderVibePlugin => {
  const provider = new ProviderImpl();

  const lifecycle = createLifecycleHooks({
    name: PLUGIN_NAME,
    telemetryEventName: "ai.provider.ready",
    onInit: (hostServices: HostServices) => {
      provider.setHostServices(hostServices);
      new TelemetryEmitter(PLUGIN_NAME, PLUGIN_VERSION, hostServices).emit(
        "ai.provider.ready",
        { provider: PLUGIN_NAME },
      );
    },
    onShutdown: async () => {
      await Promise.all(
        Array.from(provider["sessions"].keys()).map((id) =>
          provider.destroySession(id).catch(() => {}),
        ),
      );
      provider.dispose();
    },
  });

  return {
    capabilities: {
      secrets: "read",
      subprocess: true,
      gateway: false,
      telemetry: true,
    },
    name: PLUGIN_NAME,
    version: PLUGIN_VERSION,
    description: `${DISPLAY} AI agent provider for VibeControls`,
    tags: ["provider", "integration"],
    apiPrefix: API_PREFIX,
    prerequisites: [
      {
        name: CLI_COMMAND,
        kind: CLI_INSTALL_KIND,
        requiresSudo: false,
      },
    ],
    providers: { ai: provider },
    createRoutes: () => createPrereqsRoutes(),
    onServerStart: lifecycle.onServerStart,
    onServerStop: lifecycle.onServerStop,
  };
};

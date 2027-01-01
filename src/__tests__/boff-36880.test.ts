/**
 * BOFF-36880: the prompt, which carries the whole conversation from the
 * second message of a session on, must never be an argument of the vendor
 * CLI, because every local user can read process arguments (`ps`,
 * `/proc/<pid>/cmdline`). The fake CLI below fails when any argument holds
 * the marker and records what it received in a private file passed with --message-file.
 */
import { afterAll, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createPlugin } from "../index.js";
import { withPrivatePromptFile } from "../vendor-cli.js";

const MARK = "MARK-36880";
const binDir = mkdtempSync(join(tmpdir(), "aider-argv-"));
afterAll(() => rmSync(binDir, { recursive: true, force: true }));

const FAKE_CLI = `#!/bin/sh
mode() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"; }
dir="$(dirname "$0")"
printf '%s\\n' "$@" > "$dir/last-args"
for a in "$@"; do
  case "$a" in *MARK-36880*) echo "prompt passed as an argument" >&2; exit 9 ;; esac
done
f=""; prev=""
for a in "$@"; do [ "$prev" = "--message-file" ] && f="$a"; prev="$a"; done
[ -n "$f" ] || { echo "no prompt file" >&2; exit 8; }
printf '%s\\n' "$f" > "$dir/last-file"
mode "$f" > "$dir/last-file-mode"
mode "$(dirname "$f")" > "$dir/last-dir-mode"
cat "$f" > "$dir/last-input"
printf 'bytes=%s' "$(wc -c < "$dir/last-input" | tr -d ' ')"
`;

interface Ai {
  createSession: (c: Record<string, unknown>) => Promise<{ id: string }>;
  sendPrompt: (
    id: string,
    p: string,
    context?: { id: string; type: string; content: string }[],
  ) => Promise<{ content: string }>;
}

async function send(
  prompt: string,
  context?: { id: string; type: string; content: string }[],
): Promise<string> {
  const file = join(binDir, "aider");
  writeFileSync(file, FAKE_CLI);
  chmodSync(file, 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = `${binDir}:${savedPath ?? ""}`;
  try {
    const plugin = createPlugin({ name: "t", dataDir: binDir }) as unknown as {
      providers: { ai: Ai };
    };
    const ai = plugin.providers.ai;
    const s = await ai.createSession({
      name: "t",
      agentType: "aider",
      workingDirectory: binDir,
      model: "sonnet",
    });
    return (await ai.sendPrompt(s.id, prompt, context)).content;
  } finally {
    process.env.PATH = savedPath;
  }
}

describe.skipIf(process.platform === "win32")("aider prompt transport", () => {
  it("puts the prompt in a private file passed with --message-file, never in the argument list (BOFF-36880)", async () => {
    const prompt = `-leading dash, "double" and 'single' quotes, $HOME and \`ticks\` ${MARK}\nsecond line`;
    const context = [
      {
        id: "c1",
        type: "selection",
        content: `--flag-like ${MARK}\r\nwindows line`,
      },
    ];
    const reply = await send(prompt, context);
    const args = readFileSync(join(binDir, "last-args"), "utf8");
    expect(args).not.toContain(MARK);
    const input = readFileSync(join(binDir, "last-input"), "utf8");
    expect(input.startsWith(prompt)).toBe(true);
    expect(input).toContain(`--flag-like ${MARK}\r\nwindows line`);
    expect(reply).toBe(`bytes=${Buffer.byteLength(input)}`);
    const file = readFileSync(join(binDir, "last-file"), "utf8").trim();
    expect(readFileSync(join(binDir, "last-file-mode"), "utf8").trim()).toBe(
      "600",
    );
    expect(readFileSync(join(binDir, "last-dir-mode"), "utf8").trim()).toBe(
      "700",
    );
    // The file and its folder are gone once the run is over.
    expect(existsSync(file)).toBe(false);
    expect(existsSync(dirname(file))).toBe(false);
  });

  it("passes a prompt longer than one command-line argument may be", async () => {
    // Linux refuses a single argument over 128 KiB (E2BIG), so a long
    // conversation could not be sent at all as an argument.
    const prompt = `${MARK} ${"x".repeat(400_000)} ü 日本`;
    const reply = await send(prompt);
    const input = readFileSync(join(binDir, "last-input"), "utf8");
    expect(input).toBe(prompt);
    expect(reply).toBe(`bytes=${Buffer.byteLength(prompt)}`);
  });

  it("removes the prompt file when the run throws", async () => {
    let seen = "";
    await expect(
      withPrivatePromptFile(`secret ${MARK}`, async (path) => {
        seen = path;
        expect(readFileSync(path, "utf8")).toBe(`secret ${MARK}`);
        throw new Error("run failed");
      }),
    ).rejects.toThrow("run failed");
    expect(seen).not.toBe("");
    expect(existsSync(dirname(seen))).toBe(false);
  });

  it("returns the run's result when the prompt folder cannot be removed", async () => {
    let folder = "";
    const result = await withPrivatePromptFile(
      `secret ${MARK}`,
      async (path) => {
        folder = dirname(path);
        // A read-only folder makes the removal of prompt.txt fail (EACCES)
        // for a non-root user, like a file still locked on Windows.
        chmodSync(folder, 0o500);
        return "finished";
      },
    );
    expect(result).toBe("finished");
    if (existsSync(folder)) {
      chmodSync(folder, 0o700);
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

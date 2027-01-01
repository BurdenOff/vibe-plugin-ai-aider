import { afterAll, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLI_ARGS_FN,
  createPlugin,
  createPrereqsRoutes,
  providerReadiness,
} from "../index.js";
import type { VendorCliEnv } from "../vendor-cli.js";

const BIN = "/usr/bin/aider";

function host(version: string | null, present = true): VendorCliEnv {
  return {
    platform: "linux",
    env: { PATH: "/usr/bin" },
    home: "/home/u",
    execPath: "/usr/bin/bun",
    exists: (p) => present && p === BIN,
    run: () =>
      version === null
        ? { exitCode: 1, stdout: "", stderr: "boom" }
        : { exitCode: 0, stdout: `${version}\n`, stderr: "" },
  };
}

const binDir = mkdtempSync(join(tmpdir(), "aider-cli-"));
afterAll(() => rmSync(binDir, { recursive: true, force: true }));

function fakeCli(script: string): void {
  const file = join(binDir, "aider");
  writeFileSync(file, `#!/bin/sh\n${script}\n`);
  chmodSync(file, 0o755);
}

async function sendWithFakeCli(script: string) {
  fakeCli(script);
  const savedPath = process.env.PATH;
  process.env.PATH = `${binDir}:${savedPath ?? ""}`;
  try {
    const plugin = createPlugin({ name: "t", dataDir: binDir }) as unknown as {
      providers: {
        ai: {
          createSession: (
            c: Record<string, unknown>,
          ) => Promise<{ id: string }>;
          sendPrompt: (id: string, p: string) => Promise<{ content: string }>;
        };
      };
    };
    const ai = plugin.providers.ai;
    const s = await ai.createSession({
      name: "t",
      agentType: "aider",
      workingDirectory: binDir,
      model: "sonnet",
    });
    return await ai.sendPrompt(s.id, "hello");
  } finally {
    process.env.PATH = savedPath;
  }
}

describe("aider CLI arguments (BOFF-33913)", () => {
  it("runs headless with the chosen model and permission flags", () => {
    const base = { name: "t", agentType: "aider" };
    const args = CLI_ARGS_FN(
      { ...base, model: "sonnet", permissionMode: "plan" },
      "/tmp/p/prompt.txt",
    );
    expect(args.slice(0, 2)).toEqual(["--message-file", "/tmp/p/prompt.txt"]);
    expect(args).not.toContain("--message");
    expect(args).toContain("--no-check-update");
    expect(args).toContain("--no-fancy-input");
    expect(args).toContain("--no-analytics");
    expect(args).not.toContain("--analytics-disable");
    expect(args.join(" ")).toContain("--model sonnet");
    expect(args.join(" ")).toContain("--chat-mode ask");
  });

  it("finds credentials in the model, env or config files, else none", async () => {
    const { aiderCredentialSource } = await import("../index.js");
    const base = { name: "t", agentType: "aider" };
    const h = host("aider 0.86.2");
    expect(aiderCredentialSource({ ...base, model: "gpt-5" }, h, "/p")).toBe(
      "model gpt-5",
    );
    expect(
      aiderCredentialSource(
        base,
        { ...h, env: { OPENROUTER_API_KEY: "k" } },
        "/p",
      ),
    ).toBe("OPENROUTER_API_KEY");
    const files =
      (map: Record<string, string>) =>
      (p: string): string | null =>
        map[p] ?? null;
    expect(
      aiderCredentialSource(
        base,
        { ...h, readText: files({ "/p/.aider.conf.yml": "model: sonnet\n" }) },
        "/p",
      ),
    ).toBe("/p/.aider.conf.yml");
    expect(
      aiderCredentialSource(
        base,
        {
          ...h,
          readText: files({
            "/home/u/.env": "# keys\nexport OPENAI_API_KEY=sk-123 # mine\n",
          }),
        },
        "/p",
      ),
    ).toBe("/home/u/.env");
    expect(aiderCredentialSource(base, h, "/p")).toBeNull();
  });

  it("ignores config files that name no model or key", async () => {
    const { aiderCredentialSource } = await import("../index.js");
    const base = { name: "t", agentType: "aider" };
    const h = {
      ...host("aider 0.86.2"),
      readText: (p: string): string | null =>
        p === "/p/.env"
          ? 'DATABASE_URL=postgres://x\nOPENAI_API_KEY=""\nANTHROPIC_API_KEY=\n'
          : p === "/p/.aider.conf.yml"
            ? "dark-mode: true\n# model: sonnet\n"
            : null,
    };
    expect(aiderCredentialSource(base, h, "/p")).toBeNull();
  });

  it("installs through pipx, else uv (downloaded when missing)", async () => {
    const { installCli } = await import("../index.js");
    const calls: string[][] = [];
    const mk = (files: string[], code = 0) => ({
      ...host(null, false),
      exists: (p: string) => files.includes(p),
      run: (cmd: string[]) => {
        calls.push(cmd);
        return { exitCode: code, stdout: "", stderr: code ? "boom" : "" };
      },
    });
    expect((await installCli(mk(["/usr/bin/pipx"]))).message).toBe(
      "pipx install aider-chat",
    );
    const viaUv = await installCli(mk([]), async () => "/cache/uv");
    expect(viaUv.ok).toBe(true);
    expect(calls.at(-1)).toEqual([
      "/cache/uv",
      "tool",
      "install",
      "--python",
      "3.12",
      "aider-chat",
    ]);
    const failed = await installCli(mk(["/usr/bin/pipx"], 1), async () => {
      throw new Error("offline");
    });
    expect(failed.ok).toBe(false);
    expect(failed.message).toContain("pipx: boom");
    expect(failed.message).toContain("uv download: offline");
    const uvFails = await installCli(mk(["/usr/bin/uv"], 1));
    expect(uvFails.message).toContain("uv: boom");
  });

  it("is not ready without a model key", async () => {
    const r = await providerReadiness({
      ...host("aider 0.86.2"),
      env: { PATH: "/usr/bin" },
    });
    expect(r).toMatchObject({ installed: true, ready: false });
    expect(r.nextStep).toContain("OPENROUTER_API_KEY");
  });
});

describe("aider readiness", () => {
  it("is ready when the CLI runs", async () => {
    expect(
      await providerReadiness({
        ...host("aider 0.86.2"),
        env: { PATH: "/usr/bin", ANTHROPIC_API_KEY: "k" },
      }),
    ).toMatchObject({
      installed: true,
      ready: true,
    });
  });

  it("names the install step when the CLI is missing or broken", async () => {
    const missing = await providerReadiness(host(null, false));
    expect(missing.installed).toBe(false);
    expect(missing.nextStep).toContain("vibe ai install aider");
    const broken = await providerReadiness(host(null));
    expect(broken).toMatchObject({ installed: true, ready: false });
    expect(broken.nextStep).toBeTruthy();
  });
});

describe("aider prereq routes", () => {
  it("installs, reports a CLI still not on PATH, and explains failures", async () => {
    let installed = false;
    const ok = createPrereqsRoutes(
      () => {
        installed = true;
        return { ok: true, message: "installed", manual: "" };
      },
      () => (installed ? "1.0.0" : null),
    );
    const status = (await (
      await ok.handle(new Request("http://localhost/prereqs/status"))
    ).json()) as { satisfied: boolean; missing: unknown[] };
    expect(status.satisfied).toBe(false);
    expect(status.missing).toHaveLength(1);
    const res = (await (
      await ok.handle(
        new Request("http://localhost/prereqs/install", { method: "POST" }),
      )
    ).json()) as { ok: boolean };
    expect(res.ok).toBe(true);
    const again = (await (
      await ok.handle(
        new Request("http://localhost/prereqs/install", { method: "POST" }),
      )
    ).json()) as { ok: boolean };
    expect(again.ok).toBe(true);

    const lost = createPrereqsRoutes(
      () => ({ ok: true, message: "installed", manual: "" }),
      () => null,
    );
    const lostBody = (await (
      await lost.handle(
        new Request("http://localhost/prereqs/install", { method: "POST" }),
      )
    ).json()) as { ok: boolean; errors: Array<{ message: string }> };
    expect(lostBody.ok).toBe(false);
    expect(lostBody.errors[0]?.message).toContain("still not found");

    const failing = createPrereqsRoutes(
      () => ({
        ok: false,
        message: "No installer here.",
        manual: "do it by hand",
      }),
      () => null,
    );
    const failBody = (await (
      await failing.handle(
        new Request("http://localhost/prereqs/install", { method: "POST" }),
      )
    ).json()) as { errors: Array<{ message: string }> };
    expect(failBody.errors[0]?.message).toContain("No installer here.");
    expect(failBody.errors[0]?.message).toContain("do it by hand");
  });
});

describe("aider prompt errors", () => {
  it("returns the answer of a successful run", async () => {
    const r = await sendWithFakeCli("echo answer");
    expect(r.content).toBe("answer");
  });

  it("raises a failed run as an error with the next step, even with output", async () => {
    await expect(
      sendWithFakeCli(
        "echo 'litellm.AuthenticationError: invalid api key'; exit 1",
      ),
    ).rejects.toThrow("Check the API key");
  });
});

describe("aider without a model", () => {
  it("fails at once instead of opening a browser sign-in", async () => {
    const plugin = createPlugin({ name: "t", dataDir: binDir }) as unknown as {
      providers: {
        ai: {
          createSession: (
            c: Record<string, unknown>,
          ) => Promise<{ id: string }>;
          sendPrompt: (id: string, p: string) => Promise<unknown>;
        };
      };
    };
    const saved = { ...process.env };
    for (const k of Object.keys(process.env)) {
      if (/_API_KEY$|^AIDER_MODEL$/.test(k)) delete process.env[k];
    }
    const savedHome = process.env.HOME;
    process.env.HOME = binDir;
    try {
      const s = await plugin.providers.ai.createSession({
        name: "t",
        agentType: "aider",
        workingDirectory: binDir,
      });
      await expect(plugin.providers.ai.sendPrompt(s.id, "hi")).rejects.toThrow(
        "has no model to use",
      );
    } finally {
      process.env.HOME = savedHome;
      Object.assign(process.env, saved);
    }
  });
});

describe("aider model errors with exit code 0", () => {
  it("are raised as errors", async () => {
    const { aiderOutputFailed } = await import("../index.js");
    expect(aiderOutputFailed("litellm.AuthenticationError: bad key")).toBe(
      true,
    );
    expect(aiderOutputFailed("All done.")).toBe(false);
    await expect(
      sendWithFakeCli(
        "echo 'litellm.AuthenticationError: AuthenticationError: OpenAIException - invalid api key'; exit 0",
      ),
    ).rejects.toThrow("Check the API key");
  });
});

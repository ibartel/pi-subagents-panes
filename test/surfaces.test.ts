/**
 * Unit tests for the surface layer and display configuration.
 *
 * No multiplexer runs here: these cover handle encoding, config parsing, the
 * depth rule, and the response parsers each adapter relies on. The tmux
 * integration tests exercise real panes separately.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeHandle, encodeHandle } from "../extensions/subagents/surfaces/types.ts";
import {
  extractHerdrPaneId,
  extractHerdrScreen,
} from "../extensions/subagents/surfaces/herdr.ts";
import {
  extractOrcaHandle,
  extractOrcaScreen,
  orcaAdapter,
} from "../extensions/subagents/surfaces/orca.ts";
import {
  parseArchitectConfig,
  parseDefaultsConfig,
  parseDisplayConfig,
  parseModelsConfig,
} from "../extensions/subagents/status.ts";
import { DEFAULT_DISPLAY_CONFIG } from "../extensions/subagents/status.ts";
import * as subagentsModule from "../extensions/subagents/index.ts";

const testApi = (subagentsModule as any).__test__;

describe("defaults config", () => {
  it("is empty when the block is absent", () => {
    assert.deepEqual(parseDefaultsConfig({ status: { enabled: true } }), {});
  });

  it("reads model and thinking", () => {
    assert.deepEqual(
      parseDefaultsConfig({ defaults: { model: "z-ai/glm-5.3", thinking: "high" } }),
      { model: "z-ai/glm-5.3", thinking: "high" },
    );
  });

  it("rejects invalid values and unknown keys", () => {
    assert.throws(() => parseDefaultsConfig({ defaults: { thinking: "turbo" } }), /defaults\.thinking/);
    assert.throws(() => parseDefaultsConfig({ defaults: { model: "" } }), /defaults\.model/);
    assert.throws(() => parseDefaultsConfig({ defaults: { modle: "typo" } }), /defaults/);
  });
});

describe("models config", () => {
  it("is empty when the block is absent", () => {
    assert.deepEqual(parseModelsConfig({}), { annotations: {}, exclude: [], tiers: {} });
  });

  it("reads annotations, excludes and tiers", () => {
    const parsed = parseModelsConfig({
      models: {
        exclude: ["*experimental*"],
        tiers: { cheap: ["deepseek/*"] },
        annotations: { "a/model": "strong at refactors" },
      },
    });
    assert.deepEqual(parsed.exclude, ["*experimental*"]);
    assert.deepEqual(parsed.tiers, { cheap: ["deepseek/*"] });
    assert.deepEqual(parsed.annotations, { "a/model": "strong at refactors" });
  });

  it("rejects unknown keys and bad shapes", () => {
    assert.throws(() => parseModelsConfig({ models: { tier: {} } }), /unsupported key/);
    assert.throws(() => parseModelsConfig({ models: { exclude: "nope" } }), /models\.exclude/);
    assert.throws(() => parseModelsConfig({ models: { annotations: { a: 1 } } }), /annotations/);
  });

  it("accepts a thinking level on tier entries and rejects a bogus one", () => {
    assert.deepEqual(
      parseModelsConfig({ models: { tiers: { allround: ["p/id:xhigh"] } } }).tiers,
      { allround: ["p/id:xhigh"] },
    );
    assert.throws(
      () => parseModelsConfig({ models: { tiers: { deep: ["p/id:turbo"] } } }),
      /invalid thinking level/,
    );
  });
});

describe("architect config", () => {
  it("defaults to confirm-first with caps", () => {
    assert.deepEqual(parseArchitectConfig({}), { mode: "confirm", maxAgents: 4, maxDepth: 2 });
  });

  it("accepts every autonomy mode", () => {
    for (const mode of ["plan", "confirm", "auto"]) {
      assert.equal(parseArchitectConfig({ architect: { mode } }).mode, mode);
    }
  });

  it("rejects an unknown mode and non-integer caps", () => {
    assert.throws(() => parseArchitectConfig({ architect: { mode: "yolo" } }), /architect\.mode/);
    assert.throws(() => parseArchitectConfig({ architect: { maxAgents: -1 } }), /maxAgents/);
    assert.throws(() => parseArchitectConfig({ architect: { maxDepth: 1.5 } }), /maxDepth/);
  });

  it("treats 0 as disabled caps", () => {
    assert.deepEqual(parseArchitectConfig({ architect: { maxAgents: 0, maxDepth: 0 } }), {
      mode: "confirm",
      maxAgents: 0,
      maxDepth: 0,
    });
  });
});

describe("surface handles", () => {
  it("round-trips every mux", () => {
    assert.deepEqual(decodeHandle(encodeHandle("tmux", "%12")), { mux: "tmux", id: "%12" });
    assert.deepEqual(decodeHandle(encodeHandle("herdr", "w1:p3")), { mux: "herdr", id: "w1:p3" });
    assert.deepEqual(decodeHandle(encodeHandle("orca", "term_ab-12")), {
      mux: "orca",
      id: "term_ab-12",
    });
  });

  it("keeps colons inside herdr pane ids intact", () => {
    assert.equal(decodeHandle("herdr:w2:p11").id, "w2:p11");
  });

  it("rejects malformed or unknown handles", () => {
    assert.throws(() => decodeHandle("nope"), /Invalid surface handle/);
    assert.throws(() => decodeHandle("screen:%1"), /Invalid surface handle/);
    assert.throws(() => decodeHandle("tmux:"), /Invalid surface handle/);
  });
});

describe("display config", () => {
  it("defaults when the display block is absent", () => {
    assert.deepEqual(parseDisplayConfig({ status: { enabled: true } }), DEFAULT_DISPLAY_CONFIG);
  });

  it("defaults nestedMode to mode", () => {
    assert.deepEqual(parseDisplayConfig({ display: { mode: "tab" } }), {
      mode: "tab",
      nestedMode: "tab",
      multiplexer: "auto",
    });
  });

  it("keeps independent top-level and nested modes", () => {
    assert.deepEqual(
      parseDisplayConfig({
        display: { mode: "splitRight", nestedMode: "splitDown", multiplexer: "herdr" },
      }),
      { mode: "splitRight", nestedMode: "splitDown", multiplexer: "herdr" },
    );
  });

  it("rejects unknown modes and multiplexers", () => {
    assert.throws(() => parseDisplayConfig({ display: { mode: "splitLeft" } }), /display\.mode/);
    assert.throws(
      () => parseDisplayConfig({ display: { mode: "tab", nestedMode: "float" } }),
      /display\.nestedMode/,
    );
    assert.throws(
      () => parseDisplayConfig({ display: { multiplexer: "screen" } }),
      /display\.multiplexer/,
    );
  });

  it("rejects unsupported display keys", () => {
    assert.throws(
      () => parseDisplayConfig({ display: { mode: "tab", direction: "up" } }),
      /display has unsupported key/,
    );
  });
});

describe("display mode by depth", () => {
  const config = { mode: "splitRight" as const, nestedMode: "splitDown" as const };

  it("uses the top-level mode for a root session", () => {
    assert.equal(testApi.resolveDisplayModeFor(undefined, false, config), "splitRight");
  });

  it("uses the nested mode for a subagent", () => {
    assert.equal(testApi.resolveDisplayModeFor(undefined, true, config), "splitDown");
  });

  it("lets a per-agent override win at either depth", () => {
    assert.equal(testApi.resolveDisplayModeFor("tab", false, config), "tab");
    assert.equal(testApi.resolveDisplayModeFor("tab", true, config), "tab");
  });
});

describe("herdr response parsing", () => {
  it("reads the pane id from a split response", () => {
    const raw = JSON.stringify({
      id: "cli:pane:split",
      result: {
        type: "pane_info",
        pane: { pane_id: "w1:p3", tab_id: "w1:t1", workspace_id: "w1" },
      },
    });
    assert.equal(extractHerdrPaneId(raw), "w1:p3");
  });

  it("reads the root pane id from a tab-create response", () => {
    const raw = JSON.stringify({
      result: {
        type: "tab_created",
        root_pane: { pane_id: "w1:p2" },
        tab: { tab_id: "w1:t2" },
      },
    });
    assert.equal(extractHerdrPaneId(raw), "w1:p2");
  });

  it("falls back to scanning plain text output", () => {
    assert.equal(extractHerdrPaneId("created w2:p9\n"), "w2:p9");
  });

  it("throws when no pane id is present", () => {
    assert.throws(() => extractHerdrPaneId("{}"), /Could not determine the new herdr pane id/);
  });

  it("unwraps the screen text", () => {
    assert.equal(
      extractHerdrScreen(JSON.stringify({ result: { text: "line one\nline two" } })),
      "line one\nline two",
    );
    assert.equal(extractHerdrScreen("plain screen"), "plain screen");
  });
});

describe("orca response parsing", () => {
  it("finds a handle nested anywhere in the payload", () => {
    assert.equal(
      extractOrcaHandle(JSON.stringify({ ok: true, result: { terminal: { handle: "term_ab12" } } })),
      "term_ab12",
    );
    assert.equal(extractOrcaHandle('{"ok":true,"result":{"handle":"term_12-3"}}'), "term_12-3");
  });

  it("surfaces an Orca error instead of a handle", () => {
    assert.throws(
      () =>
        extractOrcaHandle(
          JSON.stringify({
            ok: false,
            error: { message: "Local terminal creation is unavailable" },
          }),
        ),
      /Orca: Local terminal creation is unavailable/,
    );
  });

  it("unwraps the rendered screen tail", () => {
    assert.equal(
      extractOrcaScreen(
        JSON.stringify({ ok: true, result: { terminal: { tail: ["a", "b"] } } }),
      ),
      "a\nb",
    );
  });
});

describe("orca create", () => {
  // A fake `orca` on PATH that records its arguments and prints a new terminal's handle.
  function withFakeOrca(handle: string | undefined, run: () => string): { args: string; result: string } {
    const dir = mkdtempSync(join(tmpdir(), "fake-orca-"));
    const log = join(dir, "args");
    writeFileSync(
      join(dir, "orca"),
      `#!/bin/sh\necho "$@" >> "${log}"\necho '{"ok":true,"result":{"handle":"term_new"}}'\n`,
    );
    chmodSync(join(dir, "orca"), 0o755);
    const saved = { PATH: process.env.PATH, handle: process.env.ORCA_TERMINAL_HANDLE, worktree: process.env.ORCA_WORKTREE_ID };
    process.env.PATH = `${dir}:${saved.PATH}`;
    if (handle === undefined) delete process.env.ORCA_TERMINAL_HANDLE;
    else process.env.ORCA_TERMINAL_HANDLE = handle;
    delete process.env.ORCA_WORKTREE_ID;
    try {
      const result = run();
      return { args: readFileSync(log, "utf8").trim(), result };
    } finally {
      process.env.PATH = saved.PATH;
      if (saved.handle === undefined) delete process.env.ORCA_TERMINAL_HANDLE;
      else process.env.ORCA_TERMINAL_HANDLE = saved.handle;
      if (saved.worktree !== undefined) process.env.ORCA_WORKTREE_ID = saved.worktree;
    }
  }

  it("splits the parent terminal", () => {
    const { args, result } = withFakeOrca("term_parent", () => orcaAdapter.create({ name: "s", mode: "splitRight" }));
    assert.equal(args, "terminal split --terminal term_parent --direction horizontal --json");
    assert.equal(result, "term_new");
  });

  it("opens a tab when the parent is an Orca chat worker, which can't be split", () => {
    const { args, result } = withFakeOrca("structworker_abc", () => orcaAdapter.create({ name: "s", mode: "splitRight" }));
    assert.equal(args, "terminal create --title s --json");
    assert.equal(result, "term_new");
  });

  it("opens a tab when there is no parent terminal", () => {
    const { args } = withFakeOrca(undefined, () => orcaAdapter.create({ name: "s", mode: "splitDown" }));
    assert.equal(args, "terminal create --title s --json");
  });
});

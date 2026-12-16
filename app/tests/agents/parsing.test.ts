import { describe, expect, test } from "bun:test";
import { helpText, parseCommand } from "../../services/agents/commands";
import { menuAction, parseMenu, renderMenu } from "../../services/agents/menu";
import { parseRepoConfig } from "../../services/agents/repoConfig";
import {
  applySuggestion,
  commentableLines,
  findOnce,
  suggestionBlock,
} from "../../services/agents/diff";
import { applyFindings } from "../../services/agents/apply";
import { resolveAgentsConfig } from "../../services/agents/config";
import type { Finding } from "../../services/agents/types";
import { testConfig } from "./fakes";

const config = testConfig();

function review(text: string) {
  const parsed = parseCommand(text, config);
  if (parsed?.kind !== "review") {
    throw new Error(`Expected a review, got ${JSON.stringify(parsed)}`);
  }
  return parsed.request;
}

describe("parseCommand", () => {
  test("ignores comments that are not commands", () => {
    expect(parseCommand("Looks good to me", config)).toBeNull();
    expect(parseCommand("I ran /webbot review yesterday", config)).toBeNull();
    expect(parseCommand("", config)).toBeNull();
  });

  test("uses the default preset with no arguments", () => {
    const request = review("/webbot review");
    expect(request.preset).toBe("quick");
    expect(request.models).toEqual(["sonnet"]);
    expect(request.mode).toBe("parallel");
  });

  test("reads a preset and its options", () => {
    const request = review("/webbot review chain --fix-each --fix-all effort=low");
    expect(request).toMatchObject({
      preset: "chain",
      mode: "sequential",
      models: ["sonnet", "gpt", "grok"],
      effort: "low",
      commitBetweenSteps: true,
      commitBeforeHandover: true,
    });
  });

  test("named models run in parallel and are merged", () => {
    const request = review("/webbot review opus gpt opus");
    expect(request.models).toEqual(["opus", "gpt"]);
    expect(request.mode).toBe("parallel");
    expect(request.synthesize).toBe(true);
    expect(request.preset).toBe("custom");
  });

  test("named models can run one after another", () => {
    const request = review("/webbot review kimi glm sequential");
    expect(request.mode).toBe("sequential");
    expect(request.synthesize).toBe(false);
  });

  test("models override a preset's models", () => {
    const request = review("/webbot review chain haiku sonnet");
    expect(request.mode).toBe("sequential");
    expect(request.models).toEqual(["haiku", "sonnet"]);
  });

  test("only reads the first line", () => {
    expect(review("/webbot review thorough\nand some notes --fix-all").commitBeforeHandover).toBe(false);
  });

  test("explains mistakes", () => {
    expect(parseCommand("/webbot review gemini", config)).toMatchObject({ kind: "error" });
    expect(parseCommand("/webbot review quick thorough", config)).toMatchObject({ kind: "error" });
    expect(parseCommand("/webbot review effort=max", config)).toMatchObject({ kind: "error" });
    expect(parseCommand("/webbot deploy", config)).toMatchObject({ kind: "error" });
    const fixEach = parseCommand("/webbot review thorough --fix-each", config);
    expect(fixEach).toMatchObject({ kind: "error" });
  });

  test("help and menu", () => {
    expect(parseCommand("/webbot", config)).toEqual({ kind: "help" });
    expect(parseCommand("/webbot help", config)).toEqual({ kind: "help" });
    expect(parseCommand("/webbot menu", config)).toEqual({ kind: "menu" });
    expect(helpText(config)).toContain("--fix-each");
  });

  test("the prefix is configurable", () => {
    const custom = testConfig({ command_prefix: "/bot" });
    expect(parseCommand("/bot review", custom)?.kind).toBe("review");
    expect(parseCommand("/webbot review", custom)).toBeNull();
  });
});

describe("config", () => {
  test("is off and in dry run by default", () => {
    const resolved = resolveAgentsConfig(undefined);
    expect(resolved.enabled).toBe(false);
    expect(resolved.dryRun).toBe(true);
  });

  test("rejects presets with unknown models", () => {
    expect(() =>
      resolveAgentsConfig({
        presets: { odd: { description: "", mode: "parallel", models: ["gemini"] } },
      }),
    ).toThrow("unknown model gemini");
  });

  test("unescapes the private key", () => {
    const resolved = testConfig({
      github_app: { app_id: "1", private_key: "a\\nb", webhook_secret: "s" },
    });
    expect(resolved.githubApp?.privateKey).toBe("a\nb");
  });
});

describe("menu", () => {
  test("round-trips", () => {
    const body = renderMenu(config, { "fix-all": true });
    const state = parseMenu(body);
    expect(Object.keys(state.presets)).toEqual(["quick", "thorough", "chain"]);
    expect(Object.values(state.presets).every((ticked) => !ticked)).toBe(true);
    expect(state.options).toEqual({ "fix-each": false, "fix-all": true });
  });

  test("starts the preset that was just ticked, with the ticked options", () => {
    const before = renderMenu(config);
    const after = before
      .replace("- [ ] In a chain", "- [x] In a chain")
      .replace("- [ ] **Chain**", "- [x] **Chain**");
    const action = menuAction(before, after, config);
    expect(action.kind).toBe("start");
    if (action.kind === "start") {
      expect(action.request.mode).toBe("sequential");
      expect(action.request.commitBetweenSteps).toBe(true);
      expect(action.request.commitBeforeHandover).toBe(false);
    }
  });

  test("ticking only an option starts nothing", () => {
    const before = renderMenu(config);
    const after = before.replace("- [ ] Commit every", "- [x] Commit every");
    expect(menuAction(before, after, config).kind).toBe("none");
  });

  test("the chain option is ignored for a parallel preset", () => {
    const before = renderMenu(config);
    const after = before
      .replace("- [ ] In a chain", "- [x] In a chain")
      .replace("- [ ] **Thorough**", "- [x] **Thorough**");
    const action = menuAction(before, after, config);
    expect(action.kind).toBe("start");
    if (action.kind === "start") {
      expect(action.request.commitBetweenSteps).toBe(false);
    }
  });
});

describe("repo config", () => {
  test("defaults to the menu and no automatic review", () => {
    expect(parseRepoConfig(null)).toEqual({ menu: true });
  });

  test("reads menu and auto", () => {
    const text = `# webbot
reviews:
  menu: false   # no menu
  auto: Thorough
other:
  auto: chain
`;
    expect(parseRepoConfig(text)).toEqual({ menu: false, auto: "thorough" });
  });

  test("auto can be switched off", () => {
    expect(parseRepoConfig("reviews:\n  auto: off\n")).toEqual({ menu: true });
  });
});

describe("diff helpers", () => {
  const patch = [
    "@@ -1,3 +1,4 @@",
    " one",
    "-two",
    "+TWO",
    "+three",
    " four",
    "@@ -10,2 +11,2 @@",
    " ten",
    "\\ No newline at end of file",
  ].join("\n");

  test("lists the new-side lines inside hunks", () => {
    expect([...commentableLines(patch)]).toEqual([1, 2, 3, 4, 11]);
    expect(commentableLines(undefined).size).toBe(0);
  });

  test("finds text that is there exactly once", () => {
    const content = "a\nb\nc\nb\n";
    expect(findOnce(content, "c\n")).toEqual({ start: 3, end: 3 });
    expect(findOnce(content, "a\nb\n")).toEqual({ start: 1, end: 2 });
    expect(findOnce(content, "b\n")).toBeNull();
    expect(findOnce(content, "z")).toBeNull();
  });

  test("applies an edit only when it matches once", () => {
    expect(applySuggestion("x = 1\ny = 2\n", { old: "y = 2", new: "y = 3" })).toEqual({
      ok: true,
      content: "x = 1\ny = 3\n",
    });
    expect(applySuggestion("a a", { old: "a", new: "b" }).ok).toBe(false);
    expect(applySuggestion("a", { old: "z", new: "b" }).ok).toBe(false);
    expect(applySuggestion("a", { old: "a", new: "a" }).ok).toBe(false);
  });

  test("offers a suggestion block for whole lines only", () => {
    const content = "def f():\n    return 1\n";
    expect(suggestionBlock(content, { old: "    return 1\n", new: "    return 2\n" })).toEqual({
      start: 2,
      end: 2,
      replacement: "    return 2",
    });
    expect(suggestionBlock(content, { old: "return 1", new: "return 2" })).toBeNull();
  });
});

describe("applyFindings", () => {
  const finding = (path: string, old: string, replacement: string): Finding => ({
    path,
    line: 1,
    severity: "bug",
    title: `fix ${old}`,
    body: "",
    suggestion: { old, new: replacement },
  });

  test("applies in order, once per identical edit, and keeps protected files", () => {
    const result = applyFindings(
      [
        finding("a.py", "x = 1", "x = 2"),
        finding("a.py", "x = 1", "x = 2"),
        finding("a.py", "x = 2", "x = 3"),
        finding("a.py", "gone", "new"),
        finding(".github/workflows/ci.yml", "on: push", "on: pull_request"),
        { path: "a.py", line: 1, severity: "bug", title: "no fix", body: "" },
      ],
      { "a.py": "x = 1\n", ".github/workflows/ci.yml": "on: push\n" },
    );
    expect(result.files).toEqual({ "a.py": "x = 3\n" });
    expect(result.applied.map((f) => f.title)).toEqual(["fix x = 1", "fix x = 2"]);
    expect(result.skipped.map((s) => s.finding.path)).toEqual([
      "a.py",
      ".github/workflows/ci.yml",
    ]);
  });
});

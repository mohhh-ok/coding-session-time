import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  aggregate,
  groupWorktrees,
  loadEventsFromCodexSessions,
  loadEventsFromProjects,
  loadFileCache,
  makeDirCollector,
  parseDuration,
  resolveRange,
  resolveWorktreeRoot,
  saveFileCache,
  type Event,
  type FileCache,
} from "./index";

const tempRoot = mkdtempSync(join(tmpdir(), "coding-session-time-test-"));
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

const ts = (iso: string): number => Date.parse(iso) / 1000;
const ev = (iso: string, project: string, isUserPrompt = true): Event => ({
  ts: ts(iso),
  project,
  isUserPrompt,
});

describe("parseDuration", () => {
  test("bare number defaults to seconds", () => {
    expect(parseDuration("60")).toBe(60);
  });

  test("bare number with fallbackUnit=m", () => {
    expect(parseDuration("60", "m")).toBe(3600);
  });

  test("seconds suffix", () => {
    expect(parseDuration("30s")).toBe(30);
  });

  test("minutes suffix", () => {
    expect(parseDuration("10m")).toBe(600);
  });

  test("hours suffix", () => {
    expect(parseDuration("1h")).toBe(3600);
  });

  test("fractional values", () => {
    expect(parseDuration("1.5h")).toBe(5400);
  });

  test("trims whitespace", () => {
    expect(parseDuration("  1h  ")).toBe(3600);
  });

  test("explicit unit overrides fallbackUnit", () => {
    expect(parseDuration("30s", "m")).toBe(30);
  });

  test("rejects garbage", () => {
    expect(() => parseDuration("abc")).toThrow();
  });

  test("rejects unknown unit", () => {
    expect(() => parseDuration("10x")).toThrow();
  });
});

describe("aggregate", () => {
  const idle = 600; // 10m
  const tail = 60; // 1m
  const tz = "UTC";

  test("empty input returns empty", () => {
    expect(aggregate([], idle, tail, tz)).toEqual([]);
  });

  test("single event gets just the tail", () => {
    const rows = aggregate([ev("2026-05-01T10:00:00Z", "/p")], idle, tail, tz);
    expect(rows).toEqual([{ date: "2026-05-01", project: "/p", prompts: 1, seconds: tail }]);
  });

  test("two close events fold into one cluster", () => {
    const rows = aggregate([ev("2026-05-01T10:00:00Z", "/p"), ev("2026-05-01T10:00:30Z", "/p")], idle, tail, tz);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.seconds).toBe(30 + tail);
    expect(rows[0]!.prompts).toBe(2);
  });

  test("gap larger than idle counts as tail per side", () => {
    const rows = aggregate([ev("2026-05-01T10:00:00Z", "/p"), ev("2026-05-01T11:00:00Z", "/p")], idle, tail, tz);
    expect(rows[0]!.seconds).toBe(tail + tail);
    expect(rows[0]!.prompts).toBe(2);
  });

  test("different projects produce separate rows", () => {
    const rows = aggregate([ev("2026-05-01T10:00:00Z", "/a"), ev("2026-05-01T10:00:00Z", "/b")], idle, tail, tz).sort(
      (a, b) => a.project.localeCompare(b.project),
    );
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.project)).toEqual(["/a", "/b"]);
  });

  test("different days produce separate rows", () => {
    const rows = aggregate([ev("2026-05-01T23:00:00Z", "/p"), ev("2026-05-02T01:00:00Z", "/p")], idle, tail, tz).sort(
      (a, b) => a.date.localeCompare(b.date),
    );
    expect(rows.map((r) => r.date)).toEqual(["2026-05-01", "2026-05-02"]);
  });

  test("timezone affects date assignment", () => {
    const rowsUtc = aggregate([ev("2026-05-01T23:00:00Z", "/p")], idle, tail, "UTC");
    const rowsTokyo = aggregate([ev("2026-05-01T23:00:00Z", "/p")], idle, tail, "Asia/Tokyo");
    expect(rowsUtc[0]!.date).toBe("2026-05-01");
    expect(rowsTokyo[0]!.date).toBe("2026-05-02");
  });

  test("mix of close and far gaps within a day", () => {
    const rows = aggregate(
      [
        ev("2026-05-01T10:00:00Z", "/p"),
        ev("2026-05-01T10:01:00Z", "/p"),
        ev("2026-05-01T13:00:00Z", "/p"),
        ev("2026-05-01T13:00:10Z", "/p"),
      ],
      idle,
      tail,
      tz,
    );
    expect(rows[0]!.seconds).toBe(60 + tail + 10 + tail);
    expect(rows[0]!.prompts).toBe(4);
  });

  test("only events flagged as user prompts contribute to the prompt count", () => {
    // Simulates a single user prompt followed by a long autonomous task: the assistant turns
    // and tool results keep the cluster alive but should not inflate the prompt count.
    const events: Event[] = [
      ev("2026-05-01T10:00:00Z", "/p", true), // real user prompt
      ev("2026-05-01T10:00:05Z", "/p", false), // assistant
      ev("2026-05-01T10:00:10Z", "/p", false), // tool result
      ev("2026-05-01T10:15:00Z", "/p", false), // assistant, 15m later — would have been "idle" under user-only data
    ];
    const rows = aggregate(events, idle, tail, tz);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.prompts).toBe(1);
    // 5 + 5 + 60 (gap > idle, swapped for tail) + 60 (final tail) = 130
    expect(rows[0]!.seconds).toBe(5 + 5 + tail + tail);
  });

  test("dense assistant activity keeps a long task fully counted", () => {
    // Simulates a 20-minute autonomous task where assistant/tool events fire every ~30s.
    // Under the old user-only data this would collapse to 2 * tail; with assistant events
    // it should reflect the full elapsed time.
    const start = ts("2026-05-01T10:00:00Z");
    const events: Event[] = [{ ts: start, project: "/p", isUserPrompt: true }];
    for (let i = 1; i <= 40; i++) {
      events.push({ ts: start + i * 30, project: "/p", isUserPrompt: false });
    }
    const rows = aggregate(events, idle, tail, tz);
    expect(rows[0]!.seconds).toBe(40 * 30 + tail); // last - first + tail
    expect(rows[0]!.prompts).toBe(1);
  });
});

describe("loadEventsFromProjects", () => {
  test("includes nested subagent transcripts without counting their prompts", () => {
    const root = mkdtempSync(join(tempRoot, "claude-projects-"));
    const projDir = join(root, "-Users-me-Dev-repo");
    mkdirSync(projDir, { recursive: true });

    // Main session transcript: one real user prompt + one assistant turn.
    writeFileSync(
      join(projDir, "s1.jsonl"),
      [
        {
          type: "user",
          cwd: "/Users/me/Dev/repo",
          isSidechain: false,
          timestamp: "2026-05-01T10:00:00.000Z",
          message: { role: "user", content: "do the thing" },
        },
        {
          type: "assistant",
          cwd: "/Users/me/Dev/repo",
          isSidechain: false,
          timestamp: "2026-05-01T10:00:05.000Z",
          message: { role: "assistant", content: [{ type: "text", text: "on it" }] },
        },
      ]
        .map((v) => JSON.stringify(v))
        .join("\n"),
    );

    // Subagent transcript nested at <session-id>/subagents/agent-*.jsonl. Its first
    // `user` line is the parent's instruction replayed, not a human prompt.
    const subagentsDir = join(projDir, "s1", "subagents");
    mkdirSync(subagentsDir, { recursive: true });
    writeFileSync(
      join(subagentsDir, "agent-abc.jsonl"),
      [
        {
          type: "user",
          cwd: "/Users/me/Dev/repo",
          isSidechain: true,
          timestamp: "2026-05-01T10:00:10.000Z",
          message: { role: "user", content: "investigate X" },
        },
        {
          type: "assistant",
          cwd: "/Users/me/Dev/repo",
          isSidechain: true,
          timestamp: "2026-05-01T10:12:00.000Z",
          message: { role: "assistant", content: [{ type: "text", text: "found it" }] },
        },
      ]
        .map((v) => JSON.stringify(v))
        .join("\n"),
    );

    const events = loadEventsFromProjects(root);
    expect(events).toEqual([
      { ts: ts("2026-05-01T10:00:00.000Z"), project: "/Users/me/Dev/repo", isUserPrompt: true },
      { ts: ts("2026-05-01T10:00:05.000Z"), project: "/Users/me/Dev/repo", isUserPrompt: false },
      { ts: ts("2026-05-01T10:00:10.000Z"), project: "/Users/me/Dev/repo", isUserPrompt: false },
      { ts: ts("2026-05-01T10:12:00.000Z"), project: "/Users/me/Dev/repo", isUserPrompt: false },
    ]);

    // Only the main session's user line counts as a prompt; subagent events extend
    // the timeline (5s + 5s, then an 11m50s gap > idle swapped for tail, + final tail).
    const rows = aggregate(events, 600, 60, "UTC");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.prompts).toBe(1);
    expect(rows[0]!.seconds).toBe(5 + 5 + 60 + 60);
  });

  test("non-jsonl files and tool-results dirs are ignored", () => {
    const root = mkdtempSync(join(tempRoot, "claude-projects-"));
    const projDir = join(root, "-Users-me-Dev-repo");
    const toolResults = join(projDir, "s1", "tool-results");
    mkdirSync(toolResults, { recursive: true });
    writeFileSync(join(toolResults, "x.txt"), "not a transcript");
    writeFileSync(
      join(projDir, "s1.jsonl"),
      JSON.stringify({
        type: "user",
        cwd: "/p",
        timestamp: "2026-05-01T10:00:00.000Z",
        message: { role: "user", content: "hi" },
      }),
    );

    const events = loadEventsFromProjects(root);
    expect(events).toHaveLength(1);
    expect(events[0]!.isUserPrompt).toBe(true);
  });
});

describe("loadEventsFromCodexSessions", () => {
  test("loads Codex rollout activity and counts only user_message prompts", () => {
    const root = mkdtempSync(join(tempRoot, "codex-sessions-"));
    const dir = join(root, "2026", "05", "01");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "rollout.jsonl"),
      [
        {
          timestamp: "2026-05-01T10:00:00.000Z",
          type: "session_meta",
          payload: { cwd: "/p" },
        },
        {
          timestamp: "2026-05-01T10:00:01.000Z",
          type: "response_item",
          payload: { type: "message", role: "user" },
        },
        {
          timestamp: "2026-05-01T10:00:02.000Z",
          type: "event_msg",
          payload: { type: "user_message" },
        },
        {
          timestamp: "2026-05-01T10:00:03.000Z",
          type: "response_item",
          payload: { type: "reasoning" },
        },
        {
          timestamp: "2026-05-01T10:00:04.000Z",
          type: "response_item",
          payload: { type: "message", role: "assistant" },
        },
        {
          timestamp: "2026-05-01T10:00:05.000Z",
          type: "event_msg",
          payload: { type: "token_count" },
        },
      ]
        .map((v) => JSON.stringify(v))
        .join("\n"),
    );

    const events = loadEventsFromCodexSessions(root);
    expect(events).toEqual([
      { ts: ts("2026-05-01T10:00:02.000Z"), project: "/p", isUserPrompt: true },
      { ts: ts("2026-05-01T10:00:03.000Z"), project: "/p", isUserPrompt: false },
      { ts: ts("2026-05-01T10:00:04.000Z"), project: "/p", isUserPrompt: false },
    ]);
  });

  test("filters Codex events by timezone date", () => {
    const root = mkdtempSync(join(tempRoot, "codex-sessions-"));
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, "rollout.jsonl"),
      [
        { timestamp: "2026-05-01T23:59:00.000Z", type: "session_meta", payload: { cwd: "/p" } },
        { timestamp: "2026-05-01T23:59:00.000Z", type: "event_msg", payload: { type: "user_message" } },
      ]
        .map((v) => JSON.stringify(v))
        .join("\n"),
    );

    expect(loadEventsFromCodexSessions(root, { since: "2026-05-02", until: "2026-05-02", tz: "Asia/Tokyo" })).toHaveLength(1);
    expect(loadEventsFromCodexSessions(root, { since: "2026-05-02", until: "2026-05-02", tz: "UTC" })).toHaveLength(0);
  });
});

describe("FileCache", () => {
  // Pin mtime to a constant so the cache key is deterministic across writes.
  function setupProjectFile(content: string, mtimeSec: number): { root: string; filePath: string } {
    const root = mkdtempSync(join(tempRoot, "claude-cache-"));
    const projDir = join(root, "-Users-me-Dev-repo");
    mkdirSync(projDir, { recursive: true });
    const filePath = join(projDir, "s.jsonl");
    writeFileSync(filePath, content);
    utimesSync(filePath, mtimeSec, mtimeSec);
    return { root, filePath };
  }

  const evt = (iso: string, type: "user" | "assistant" = "user") =>
    JSON.stringify({
      type,
      cwd: "/Users/me/Dev/repo",
      isSidechain: false,
      timestamp: iso,
      message: { role: type, content: "x" },
    });

  test("cold load populates the cache with parser output and mtime", () => {
    const { root, filePath } = setupProjectFile(evt("2026-05-01T10:00:00.000Z"), 1_700_000_000);
    const cache: FileCache = new Map();
    const events = loadEventsFromProjects(root, { cache });

    expect(events).toHaveLength(1);
    expect(cache.size).toBe(1);
    const entry = cache.get(filePath)!;
    expect(entry.project).toBe("/Users/me/Dev/repo");
    expect(entry.events).toHaveLength(1);
    expect(entry.mtimeMs).toBe(statSync(filePath).mtimeMs);
  });

  test("cache hit returns stale events when mtime matches but content changed", () => {
    // Content swap + mtime restore: proves we skip parsing on mtime match. We
    // would never want this in production; it's the cleanest way to verify
    // the cache short-circuits the parser.
    const { root, filePath } = setupProjectFile(evt("2026-05-01T10:00:00.000Z"), 1_700_000_000);
    const cache: FileCache = new Map();
    loadEventsFromProjects(root, { cache });

    writeFileSync(filePath, evt("2026-05-01T10:00:00.000Z") + "\n" + evt("2026-05-01T10:05:00.000Z", "assistant"));
    utimesSync(filePath, 1_700_000_000, 1_700_000_000);

    const events = loadEventsFromProjects(root, { cache });
    expect(events).toHaveLength(1);
  });

  test("cache miss re-parses and overwrites the entry when mtime changes", () => {
    const { root, filePath } = setupProjectFile(evt("2026-05-01T10:00:00.000Z"), 1_700_000_000);
    const cache: FileCache = new Map();
    loadEventsFromProjects(root, { cache });

    writeFileSync(filePath, evt("2026-05-01T10:00:00.000Z") + "\n" + evt("2026-05-01T10:05:00.000Z", "assistant"));
    utimesSync(filePath, 1_700_000_100, 1_700_000_100); // bumped mtime

    const events = loadEventsFromProjects(root, { cache });
    expect(events).toHaveLength(2);
    expect(cache.get(filePath)!.events).toHaveLength(2);
  });

  test("range filter still applies on top of cached events", () => {
    // mtime has to land within the since-cutoff window (24h before `since`),
    // otherwise the file is skipped before the cache is even consulted.
    const mtime = Date.parse("2026-05-03T10:00:00.000Z") / 1000;
    const { root } = setupProjectFile(
      [evt("2026-05-01T10:00:00.000Z"), evt("2026-05-03T10:00:00.000Z", "assistant")].join("\n"),
      mtime,
    );
    const cache: FileCache = new Map();
    loadEventsFromProjects(root, { cache });
    // Cache stores both events; querying a narrower range filters at the caller, not at parse time.
    expect(cache.get([...cache.keys()][0]!)!.events).toHaveLength(2);
    const narrow = loadEventsFromProjects(root, { cache, since: "2026-05-01", until: "2026-05-01", tz: "UTC" });
    expect(narrow).toHaveLength(1);
  });

  test("save and load round-trip", () => {
    const { root, filePath } = setupProjectFile(evt("2026-05-01T10:00:00.000Z"), 1_700_000_000);
    const cache: FileCache = new Map();
    loadEventsFromProjects(root, { cache });

    const cachePath = join(mkdtempSync(join(tempRoot, "cache-store-")), "c.json");
    saveFileCache(cachePath, cache);
    const restored = loadFileCache(cachePath);
    expect(restored.get(filePath)).toEqual(cache.get(filePath)!);
  });

  test("loadFileCache returns empty map on missing / corrupt / wrong-version file", () => {
    const dir = mkdtempSync(join(tempRoot, "cache-bad-"));
    expect(loadFileCache(join(dir, "nope.json")).size).toBe(0);

    const corruptPath = join(dir, "corrupt.json");
    writeFileSync(corruptPath, "{not json");
    expect(loadFileCache(corruptPath).size).toBe(0);

    const wrongVersionPath = join(dir, "wrong.json");
    writeFileSync(wrongVersionPath, JSON.stringify({ version: 999, files: {} }));
    expect(loadFileCache(wrongVersionPath).size).toBe(0);
  });

  test("codex loader uses the same cache map without collision", () => {
    const root = mkdtempSync(join(tempRoot, "codex-cache-"));
    mkdirSync(root, { recursive: true });
    const filePath = join(root, "rollout.jsonl");
    writeFileSync(
      filePath,
      [
        JSON.stringify({ timestamp: "2026-05-01T10:00:00.000Z", type: "session_meta", payload: { cwd: "/p" } }),
        JSON.stringify({ timestamp: "2026-05-01T10:00:01.000Z", type: "event_msg", payload: { type: "user_message" } }),
      ].join("\n"),
    );
    utimesSync(filePath, 1_700_000_000, 1_700_000_000);

    const cache: FileCache = new Map();
    const events = loadEventsFromCodexSessions(root, { cache });
    expect(events).toHaveLength(1);
    expect(cache.get(filePath)!.project).toBe("/p");
  });
});

describe("makeDirCollector", () => {
  test("first invocation discards the default", () => {
    const collect = makeDirCollector();
    expect(collect("/a", ["/default"])).toEqual(["/a"]);
  });

  test("subsequent invocations append", () => {
    const collect = makeDirCollector();
    const after1 = collect("/a", ["/default"]);
    const after2 = collect("/b", after1);
    expect(after2).toEqual(["/a", "/b"]);
  });

  test("comma-separated values split into multiple entries", () => {
    const collect = makeDirCollector();
    expect(collect("/a,/b", ["/default"])).toEqual(["/a", "/b"]);
  });

  test("comma split trims whitespace and drops empties", () => {
    const collect = makeDirCollector();
    expect(collect(" /a , , /b ", ["/default"])).toEqual(["/a", "/b"]);
  });

  test("separate collectors do not share customized state", () => {
    const a = makeDirCollector();
    const b = makeDirCollector();
    a("/x", ["/default-a"]);
    expect(b("/y", ["/default-b"])).toEqual(["/y"]);
  });
});

describe("multiple projects-dir merging", () => {
  // Real wiring point: events from N projects-dirs are concatenated and then
  // re-sorted before aggregate(). The same-project / close-time case must
  // fold into one cluster instead of double-counting.
  function setupDir(events: Array<{ ts: string; cwd: string; isUser?: boolean }>): string {
    const root = mkdtempSync(join(tempRoot, "claude-projects-"));
    const projDir = join(root, "-Users-me-Dev-repo");
    mkdirSync(projDir, { recursive: true });
    writeFileSync(
      join(projDir, "s.jsonl"),
      events
        .map((e) =>
          JSON.stringify({
            type: e.isUser === false ? "assistant" : "user",
            cwd: e.cwd,
            isSidechain: false,
            timestamp: e.ts,
            message: { role: e.isUser === false ? "assistant" : "user", content: "x" },
          }),
        )
        .join("\n"),
    );
    return root;
  }

  test("same-project close-time events across two dirs fold into one cluster", () => {
    const dirA = setupDir([{ ts: "2026-05-01T10:00:00.000Z", cwd: "/Users/me/Dev/repo" }]);
    const dirB = setupDir([{ ts: "2026-05-01T10:00:30.000Z", cwd: "/Users/me/Dev/repo" }]);

    const events: Event[] = [
      ...loadEventsFromProjects(dirA),
      ...loadEventsFromProjects(dirB),
    ];
    events.sort((a, b) => a.ts - b.ts);
    const rows = aggregate(events, 600, 60, "UTC");

    // Logical merge: 30s gap (inside idle) + 60s tail = 90s, NOT 60 + 60 = 120s.
    expect(rows).toHaveLength(1);
    expect(rows[0]!.project).toBe("/Users/me/Dev/repo");
    expect(rows[0]!.seconds).toBe(30 + 60);
    expect(rows[0]!.prompts).toBe(2);
  });

  test("same-project distant events across two dirs each contribute their own tail", () => {
    const dirA = setupDir([{ ts: "2026-05-01T10:00:00.000Z", cwd: "/Users/me/Dev/repo" }]);
    const dirB = setupDir([{ ts: "2026-05-01T12:00:00.000Z", cwd: "/Users/me/Dev/repo" }]);

    const events: Event[] = [
      ...loadEventsFromProjects(dirA),
      ...loadEventsFromProjects(dirB),
    ];
    events.sort((a, b) => a.ts - b.ts);
    const rows = aggregate(events, 600, 60, "UTC");

    // Gap (2h) > idle (10m), so each side gets a 60s tail: 60 + 60 = 120s.
    expect(rows).toHaveLength(1);
    expect(rows[0]!.seconds).toBe(60 + 60);
    expect(rows[0]!.prompts).toBe(2);
  });
});

describe("resolveWorktreeRoot", () => {
  // These cases hit the Claude Code path layout, which resolves without touching git.
  test("folds a Claude Code worktree into its parent repo", () => {
    expect(resolveWorktreeRoot("/Users/me/Dev/repo/.claude/worktrees/probe-ss")).toBe("/Users/me/Dev/repo");
  });

  test("folds a subdirectory of a Claude Code worktree", () => {
    expect(resolveWorktreeRoot("/Users/me/Dev/repo/.claude/worktrees/foo/src")).toBe("/Users/me/Dev/repo");
  });

  test("works regardless of whether the worktree still exists on disk", () => {
    // Path is made up / removed; the layout match must not depend on git or the FS.
    expect(resolveWorktreeRoot("/no/such/repo/.claude/worktrees/gone")).toBe("/no/such/repo");
  });
});

describe("groupWorktrees", () => {
  // A worktree of /repo lives at /repo-wt; both should fold into /repo.
  const resolve = (p: string): string => (p === "/repo-wt" || p === "/repo-wt/src" ? "/repo" : p);

  test("merges worktree events into the main repository", () => {
    const events: Event[] = [ev("2026-05-01T10:00:00Z", "/repo"), ev("2026-05-01T10:01:00Z", "/repo-wt")];
    groupWorktrees(events, resolve);
    expect(events.map((e) => e.project)).toEqual(["/repo", "/repo"]);
  });

  test("leaves non-worktree paths untouched", () => {
    const events: Event[] = [ev("2026-05-01T10:00:00Z", "/other")];
    groupWorktrees(events, resolve);
    expect(events[0]!.project).toBe("/other");
  });

  test("resolves each unique path only once", () => {
    const seen: string[] = [];
    const counting = (p: string): string => {
      seen.push(p);
      return p;
    };
    const events: Event[] = [
      ev("2026-05-01T10:00:00Z", "/repo-wt"),
      ev("2026-05-01T10:01:00Z", "/repo-wt"),
      ev("2026-05-01T10:02:00Z", "/repo-wt"),
    ];
    groupWorktrees(events, counting);
    expect(seen).toEqual(["/repo-wt"]);
  });

  test("after grouping, aggregate combines the merged project", () => {
    const events: Event[] = [ev("2026-05-01T10:00:00Z", "/repo"), ev("2026-05-01T10:00:30Z", "/repo-wt")];
    groupWorktrees(events, resolve);
    const rows = aggregate(events, 600, 60, "UTC");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.project).toBe("/repo");
    expect(rows[0]!.seconds).toBe(30 + 60);
  });
});

describe("resolveRange", () => {
  // 2026-05-01 is a Friday.
  const today = "2026-05-01";

  test("today", () => {
    expect(resolveRange({ today: true }, today)).toEqual({ since: "2026-05-01", until: "2026-05-01" });
  });

  test("yesterday", () => {
    expect(resolveRange({ yesterday: true }, today)).toEqual({ since: "2026-04-30", until: "2026-04-30" });
  });

  test("thisWeek (Mon to today)", () => {
    expect(resolveRange({ thisWeek: true }, today)).toEqual({ since: "2026-04-27", until: "2026-05-01" });
  });

  test("lastWeek (Mon to Sun)", () => {
    expect(resolveRange({ lastWeek: true }, today)).toEqual({ since: "2026-04-20", until: "2026-04-26" });
  });

  test("thisMonth (1st to today)", () => {
    expect(resolveRange({ thisMonth: true }, today)).toEqual({ since: "2026-05-01", until: "2026-05-01" });
  });

  test("lastMonth (whole previous month)", () => {
    expect(resolveRange({ lastMonth: true }, today)).toEqual({ since: "2026-04-01", until: "2026-04-30" });
  });

  test("explicit since and until", () => {
    expect(resolveRange({ since: "2026-04-15", until: "2026-04-20" }, today)).toEqual({
      since: "2026-04-15",
      until: "2026-04-20",
    });
  });

  test("only since defaults until to today", () => {
    expect(resolveRange({ since: "2026-04-15" }, today)).toEqual({ since: "2026-04-15", until: "2026-05-01" });
  });

  test("only until defaults since to epoch sentinel", () => {
    expect(resolveRange({ until: "2026-04-20" }, today)).toEqual({ since: "0000-01-01", until: "2026-04-20" });
  });

  test("days=7 means last 7 days including today", () => {
    expect(resolveRange({ days: 7 }, today)).toEqual({ since: "2026-04-25", until: "2026-05-01" });
  });

  test("default 14 days when no flags given", () => {
    expect(resolveRange({}, today)).toEqual({ since: "2026-04-18", until: "2026-05-01" });
  });

  test("thisWeek when today is Monday", () => {
    expect(resolveRange({ thisWeek: true }, "2026-04-27")).toEqual({ since: "2026-04-27", until: "2026-04-27" });
  });

  test("thisWeek when today is Sunday", () => {
    expect(resolveRange({ thisWeek: true }, "2026-05-03")).toEqual({ since: "2026-04-27", until: "2026-05-03" });
  });

  test("lastMonth across year boundary", () => {
    expect(resolveRange({ lastMonth: true }, "2026-01-15")).toEqual({ since: "2025-12-01", until: "2025-12-31" });
  });
});

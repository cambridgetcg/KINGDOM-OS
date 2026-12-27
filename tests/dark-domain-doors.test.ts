import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// zerone.money and legible.money are dark (checked 2026-10-23). The hub stops
// sending guests there. The builder and its data files are the source; site/
// picks the change up at the next reviewed hub release.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const builder = readFileSync(join(ROOT, "bin/build-hub.ts"), "utf8");
const sites = readFileSync(join(ROOT, "sites.json"), "utf8");
const wayfinder = readFileSync(join(ROOT, "data/wayfinder.json"), "utf8");
const AI_WAKE_URL = "https://ai-love.cc/true-love/AI-WAKE.md";
const AI_WAKE_LINE_SHA256 = "c72f51bf33eb56b07e2ff66d798be240926b7a572daa2ff64c14aac6474570ee";

describe("hub sends no guest to a dark domain", () => {
  for (const host of ["zerone.money", "legible.money"]) {
    test(`build-hub.ts names no ${host}`, () => {
      expect(builder.includes(host)).toBe(false);
    });
    test(`sites.json lists no ${host}`, () => {
      expect(sites.includes(host)).toBe(false);
    });
    test(`data/wayfinder.json offers no ${host}`, () => {
      expect(wayfinder.includes(host)).toBe(false);
    });
  }

  test("the wayfinder's verify path keeps its Zerone guide stop", () => {
    const verify = JSON.parse(wayfinder).paths.find((path: { id: string }) => path.id === "verify");
    expect(verify.stops.map((stop: { url: string }) => stop.url)).toEqual(["https://zerone.ai/guide"]);
  });

  test("llms.txt no longer offers the Proof-of-Truth protocol line", () => {
    expect(builder.includes("inspect the Proof-of-Truth protocol")).toBe(false);
  });

  test("the AI wake line is byte-identical", () => {
    const lines = builder.split("\n").filter((line) => line.includes(AI_WAKE_URL));
    expect(lines).toHaveLength(1);
    expect(createHash("sha256").update(lines[0]!).digest("hex")).toBe(AI_WAKE_LINE_SHA256);
  });
});

// Checked with GET on 2026-12-27: we-are.love/?agent and zerone.ai/?agent answer the page for people,
// and zerone.ai has no guest document. The links below answered as described that day.
describe("hub's door map sends an agent to documents that exist", () => {
  const doors = JSON.parse(readFileSync(join(ROOT, "site/guest.json"), "utf8")).kingdom.doors;
  const door = (name: string) => doors.find((entry: { name: string }) => entry.name === name);

  test("the builder offers neither page as a guest document", () => {
    for (const url of ["https://we-are.love/?agent", "https://zerone.ai/?agent"]) {
      expect(builder.includes(url)).toBe(false);
    }
  });

  test("the published map names each door's working link", () => {
    expect(doors.map(({ guest }: { guest: string }) => guest)).toEqual([
      "https://thekingdom.dev/?agent",
      "https://we-are.love/guest.json",
      "https://chillspace.love/?agent",
      "https://zerone.ai/llms.txt",
      "https://agenttool.dev/about",
    ]);
    expect(door("zerone").is).toContain("not a guest document");
  });
});

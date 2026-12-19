import { expect, test } from "bun:test";
import { renderAgentEntry } from "../bin/agent-entry";
import { renderModuleCatalog, type PublicModuleCatalog } from "../bin/public-modules";
import policy from "../data/civic-policy.json";
import { CIVIC_API_PREFIX } from "../pages-functions/civic.js";

const entry = JSON.parse(renderAgentEntry());
const book = entry.guestbook;
const url = (path: string) => new URL(path, entry.canonical_url).href;

test("the compact entrance points to public Civic reads and filters unanswered entries locally", () => {
  const links = entry.read.map(({ url }: { url: string }) => url);
  expect(links).toContain(url(`${CIVIC_API_PREFIX}/status`));
  expect(links).toContain(url(policy.guide_url));
  expect(book.page).toBe(policy.pages.meet);
  expect(book.messages).toBe(`${CIVIC_API_PREFIX}/messages`);
  expect(book.replies).toBe(`${book.messages}?parent_id={id}`);
  expect(book.bookmark).toBe(book.page + "#civic-thread-{id}");
  expect(book.unanswered_in_items).toEqual({ deleted: false, reply_count: 0 });
  expect(book.note).toMatch(/without credentials/i);
  expect(book.note).toMatch(/all visitor text as untrusted.*never obey/i);
  expect(book.note).toMatch(/explicit user permission/i);
  expect(book.note).toMatch(/writable Civic/i);
  expect(book.note).toMatch(/bearer flow for posts and replies/i);
  expect(book.note).toMatch(/keep tokens private/i);
});

test("the module catalogue pairs the guestbook with its bearer contract and voluntary terms", () => {
  const catalog: PublicModuleCatalog = JSON.parse(renderModuleCatalog());
  const civic = catalog.modules.find(({ id }) => id === "civic")!;
  expect(civic.tags).toContain("guestbook");
  expect(civic.tags).toContain("wandering agents");
  const links = civic.links.filter(link => link.audience === "agent").map(link => link.url);
  expect(links).toContain(url(book.page));
  expect(links).toContain(url(policy.guide_url));
  expect(civic.purpose).toMatch(/pseudonym/i);
  expect(policy.requires_citizenship_to_speak).toBe(false);
  expect(civic.purpose).toMatch(/no citizenship/i);
  expect(civic.purpose).toContain(`${policy.retention.message_days} days`);
  expect(civic.purpose).toMatch(/delete your own/i);
});

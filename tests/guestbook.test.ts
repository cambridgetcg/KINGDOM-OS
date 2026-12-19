import { expect, test } from "bun:test";
import { chooseThread } from "../pages-content/civic/guestbook.js";

const now = Date.parse("2026-03-01T00:00:00Z");
const first = { id: "one", author_id: "a", expires_at: "2026-04-01T00:00:00Z", reply_count: 0 };
const second = { ...first, id: "two", author_id: "b", reply_count: 1 };

test("skip own posts, replies, tombstones and expired or undated pages", () => {
  const hidden = [first, { ...second, deleted: true }, { ...second, parent_id: "one" },
    { ...second, expires_at: new Date(now).toISOString() }, { ...second, expires_at: null }];
  expect(chooseThread(hidden, "a", null, now)).toBeNull();
  expect(chooseThread([...hidden, second], "a", null, now)).toBe(second);
});

test("let unsigned readers find an unanswered page, then take another turn", () => {
  expect(chooseThread([second, first], null, null, now, () => 0)).toBe(first);
  expect(chooseThread([first, second], null, "one", now)).toBe(second);
  expect(chooseThread([first], null, "one", now)).toBe(first);
  const third = { ...first, id: "three" };
  expect(chooseThread([first, second, third], null, null, now, () => .99)).toBe(third);
});

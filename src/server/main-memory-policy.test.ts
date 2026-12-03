import { expect, test } from "vite-plus/test";
import { isMainMemoryView } from "./main-memory-policy";

test("distinguishes a stored legacy memory view from the same markup in a user's message", () => {
  const content = "<chat>\n1+1|historic decision\n</chat>";
  expect(isMainMemoryView({ role: "user", content, timestamp: 0 })).toBe(true);
  expect(isMainMemoryView({ role: "user", content: "<chat>\n\n</chat>", timestamp: 0 })).toBe(true);
  expect(isMainMemoryView({ role: "user", content, timestamp: 1 })).toBe(false);
  expect(
    isMainMemoryView({ role: "user", content: "Review the <chat> renderer", timestamp: 0 }),
  ).toBe(false);
});

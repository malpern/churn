import { describe, expect, it } from "vitest";

import { paragraphs, parseInline, storyIdFor } from "./story-text";

describe("parseInline", () => {
  it("reads bold, italic and links, inside each other too", () => {
    expect(parseInline("**Role:** a *very* [good **one**](movie:33).")).toEqual([
      { type: "strong", children: [{ type: "text", text: "Role:" }] },
      { type: "text", text: " a " },
      { type: "em", children: [{ type: "text", text: "very" }] },
      { type: "text", text: " " },
      {
        type: "link",
        href: "movie:33",
        children: [{ type: "text", text: "good " }, { type: "strong", children: [{ type: "text", text: "one" }] }],
      },
      { type: "text", text: "." },
    ]);
  });

  it("leaves links that aren't to the web or a movie as text", () => {
    for (const text of ["[x](javascript:alert(1))", "[x](http://plain.test)", "3 * 4 * 5", "a [b] (c)"]) {
      expect(parseInline(text)).toEqual([{ type: "text", text }]);
    }
  });
});

it("splits paragraphs on blank lines", () => {
  expect(paragraphs("One\nstill one\n\n\nTwo\n")).toEqual(["One\nstill one", "Two"]);
});

it("makes a story's id from its file name", () => {
  expect(storyIdFor("Snow Day (2026–27).json")).toBe("snow-day-2026-27");
  expect(storyIdFor("Amélie.JSON")).toBe("amelie");
});

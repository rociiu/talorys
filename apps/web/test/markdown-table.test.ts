import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "../src/components/Markdown";

describe("markdown tables", () => {
  it("wraps tables in a horizontally scrollable container", () => {
    const md = ["| Column A | Column B |", "| --- | --- |", "| One | Two |"].join("\n");
    const html = renderToStaticMarkup(createElement(Markdown, { content: md }));
    expect(html).toContain('<div class="overflow-x-auto"><table>');
  });
});

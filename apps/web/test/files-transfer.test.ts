import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { Markdown } from "../src/components/Markdown";
import { formatBytes } from "../src/lib/file-transfer";
import { fileKeys } from "../src/hooks/files";

const UUID = "11111111-1111-4111-8111-111111111111";

describe("Files frontend utilities and Markdown integration", () => {
  it("formats byte sizes cleanly", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KiB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5 MiB");
    expect(formatBytes(2_500_000_000)).toBe("2.5 GB");
  });

  it("builds stable hierarchical query keys", () => {
    expect(fileKeys.capability).toEqual(["files", "capability"]);
    expect(fileKeys.detail(UUID)).toEqual(["files", "detail", UUID]);
    expect(fileKeys.entityFiles("task", "t1")).toEqual(["files", "entity", "task", "t1"]);
  });

  it("renders valid talorys-file:// links safely as internal Files routes", () => {
    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(Markdown, { content: `See [Architecture Spec](talorys-file://${UUID}) for details.` }),
      ),
    );
    expect(html).toContain(`href="/files/${UUID}"`);
    expect(html).toContain("Architecture Spec");
    expect(html).not.toContain('target="_blank"');
  });

  it("strips dangerous URL protocols and malformed talorys-file:// links", () => {
    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(Markdown, {
          content: [
            "[XSS](javascript:alert(1))",
            "[Data](data:text/html,<script>alert(1)</script>)",
            "[BadFile](talorys-file://../../etc/passwd)",
          ].join(" "),
        }),
      ),
    );
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("data:text/html");
    expect(html).not.toContain("/etc/passwd");
  });
});

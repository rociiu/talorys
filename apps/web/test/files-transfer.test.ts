import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Markdown } from "../src/components/Markdown";
import { formatBytes, importCompleteFilesBackup } from "../src/lib/file-transfer";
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

describe("Complete Files restore", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("only counts newly restored versions and preserves failures and conflicts", async () => {
    const [ready, fresh, reused, failed, conflict, absent] = Array.from({ length: 6 }, () => crypto.randomUUID());
    const imported = {
      files_imported: 5,
      versions_reused: 1,
      versions_awaiting_binary: 4,
      awaiting_version_ids: [fresh, reused, failed, absent],
      conflicts: [{ version_id: conflict, reason: "immutable_version_collision" }],
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ imported }))
      .mockResolvedValueOnce(Response.json({ object: { version_id: fresh, reused: false } }))
      .mockResolvedValueOnce(Response.json({ object: { version_id: reused, reused: true } }))
      .mockResolvedValueOnce(new Response(null, { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);
    const binaries = [ready, fresh, fresh, conflict, reused, failed, crypto.randomUUID()]
      .map((id) => new File(["data"], `${id}.bin`));
    const result = await importCompleteFilesBackup({}, binaries);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(result).toEqual({
      summary: imported,
      binaries_restored: 1,
      binaries_reused: 2,
      binaries_failed: [`${failed}.bin`],
      binaries_missing: 2,
    });
  });
});

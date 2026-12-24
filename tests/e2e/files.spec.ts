import { expect, type Page, test } from "@playwright/test";

const PASSWORD = process.env.TALORYS_DEV_PASSWORD || "talorys-dev-password";

async function login(page: Page) {
  await page.goto("/");
  await page.getByPlaceholder("Owner password").fill(PASSWORD);
  await page.getByRole("button", { name: "Unlock" }).click();
  await expect(page.getByRole("heading", { name: /Good (morning|afternoon|evening)/ })).toBeVisible();
}

const FILE_ID = "11111111-1111-4111-8111-111111111111";
const VERSION_ID = "22222222-2222-4222-8222-222222222222";
const FOLDER_ID = "33333333-3333-4333-8333-333333333333";

test.describe("Talorys Files & Connected Workspace", () => {
  test("connects Files with a private OAuth client and retries verification without reauthorization @mobile", async ({ page, isMobile }) => {
    await login(page);
    const origin = new URL(page.url()).origin;
    const redirect = origin + "/settings/cloudflare";
    let configured = false;
    let callbacks = 0;
    let checks = 0;
    await page.route("**/api/files/setup", (r) => r.fulfill({ json: { target: {
      account: "a".repeat(32), worker: "talorys-alpha123-agent", bucket: "talorys-alpha123-files", redirect,
    } } }));
    await page.route("**/api/files/capability", (r) => r.fulfill({ json: { configured, enabled: true, degraded: false, last_storage_ok_at: checks >= 2 ? new Date().toISOString() : null } }));
    await page.route("**/api/files/setup/start", (r) => {
      expect(r.request().postDataJSON()).toEqual({ client_id: "private-client", accept_billing: true });
      return r.fulfill({ json: { url: "https://dash.cloudflare.com/oauth2/auth?client_id=private-client" } });
    });
    await page.route("https://dash.cloudflare.com/**", (r) => r.fulfill({
      contentType: "text/html", body: `<script>location.replace("${redirect}#code=test-only&state=${FILE_ID}")</script>`,
    }));
    await page.route("**/api/files/setup/finish", (r) => {
      callbacks++;
      expect(r.request().postDataJSON()).toEqual({ state: FILE_ID, code: "test-only" });
      configured = true;
      // A Worker self-update can interrupt the response after the binding is applied.
      if (isMobile) return r.abort("connectionreset");
      return r.fulfill({ json: { status: "deploying" } });
    });
    await page.route("**/api/files/health-check", (r) => {
      checks++;
      if (checks === 1) return isMobile ? r.abort("connectionreset") : r.fulfill({ json: { ok: false } });
      return r.fulfill({ json: { ok: true, latency_ms: 3 } });
    });
    await page.goto("/settings?tab=Integrations");
    await expect(page.getByText("npx create-talorys@latest enable files", { exact: true })).toBeVisible();
    await expect(page.getByLabel("OAuth client ID", { exact: true })).not.toBeVisible();
    await page.getByText("Set up without a terminal (private OAuth)", { exact: true }).click();
    await expect(page.getByText(redirect, { exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Open Cloudflare OAuth clients" })).toHaveAttribute("href", "https://dash.cloudflare.com/?to=/:account/oauth-clients");
    await page.getByLabel("OAuth client ID", { exact: true }).fill(" private-client ");
    const authorize = page.getByRole("button", { name: "Authorize with Cloudflare" });
    await expect(authorize).toBeDisabled();
    await page.getByRole("checkbox", { name: /I understand R2/ }).check();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await authorize.click();
    await expect(page.getByText("Storage health check failed", { exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Open Files" })).toHaveCount(0);
    await page.getByRole("button", { name: "Check storage" }).click();
    await expect(page.getByRole("link", { name: "Open Files" })).toBeVisible({ timeout: 12_000 });
    await expect(page).toHaveURL(origin + "/settings?tab=Integrations");
    expect(callbacks).toBe(1);
    expect(checks).toBe(2);
  });

  test("cancelling authorization clears the callback and returns to setup", async ({ page }) => {
    await login(page);
    await page.route("**/api/files/setup/finish", (r) => {
      expect(r.request().postDataJSON()).toEqual({ state: FILE_ID });
      return r.fulfill({ json: { status: "cancelled" } });
    });
    await page.goto(`/settings/cloudflare#error=access_denied&state=${FILE_ID}`);
    await expect(page.getByText(/Authorization cancelled/)).toBeVisible();
    await expect(page).toHaveURL(/settings\?tab=Integrations$/);
    await page.getByRole("link", { name: "Open Settings" }).click();
    await expect(page.getByRole("heading", { name: "Enable Files" })).toBeVisible();
  });

  test("the Files announcement stays dismissed after reload @mobile", async ({ page }) => {
    await login(page);
    const notice = page.getByRole("region", { name: "New in Talorys: Files" });
    await expect(notice.getByRole("link", { name: "Enable Files" })).toHaveAttribute("href", "/settings?tab=Integrations");
    await notice.getByRole("button", { name: "Dismiss Files announcement" }).click();
    await expect(notice).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole("region", { name: "Daily overview" })).toBeVisible();
    await expect(notice).toHaveCount(0);
  });

  test("hides Files navigation by default and guides Files activation in Settings without reloading @mobile", async ({ page }) => {
    await login(page);

    // Default local dev config has no R2 binding: Files is hidden in nav and announced as optional.
    await expect(page.getByRole("navigation", { name: "Main" }).first().getByRole("link", { name: "Files" })).toHaveCount(0);
    const notice = page.getByRole("region", { name: "New in Talorys: Files" });
    await expect(notice.getByRole("link", { name: "Enable Files" })).toHaveAttribute("href", "/settings?tab=Integrations");

    // Direct navigation to /files links directly to the setup guide in Settings.
    await page.goto("/files");
    await expect(page.getByRole("heading", { name: "Files", exact: true })).toBeVisible();
    await expect(page.getByText("Files storage is not enabled")).toBeVisible();
    await page.getByRole("link", { name: "Enable Files" }).click();
    await expect(page).toHaveURL(/settings\?tab=Integrations/);
    await expect(page.getByRole("heading", { name: "Enable Files" })).toBeVisible();
    const dashboard = page.getByRole("link", { name: "Cloudflare R2 dashboard" });
    await expect(dashboard).toHaveAttribute("href", "https://dash.cloudflare.com/?to=/:account/r2/overview");
    await expect(dashboard).toHaveAttribute("target", "_blank");
    await expect(page.getByText(/Storage & databases → R2 → Overview/)).toBeVisible();
    await expect(page.getByText(/payment method even on the free tier/i)).toBeVisible();
    await expect(page.getByText(/skip Files now and enable it later/i)).toBeVisible();
    await expect(page.getByText("npx create-talorys@latest enable files", { exact: true })).toBeVisible();
    await page.getByText("Find your folder or fix access").click();
    await expect(page.getByText(/Workers R2 Storage → Edit/)).toBeVisible();
    const check = page.getByRole("button", { name: "Check storage" });
    await check.click();
    await expect(page.getByRole("status").filter({ hasText: /No bucket connected yet/ })).toBeVisible();

    // Once R2 binding becomes available, Check storage refreshes capability without a full page reload.
    await page.route("**/api/files/capability", (route) =>
      route.fulfill({
        json: {
          configured: true,
          enabled: true,
          available: true,
          degraded: false,
          ai_conversion_available: false,
          indexing_available: true,
          last_storage_ok_at: new Date().toISOString(),
          limits: {
            max_storage_bytes: 8_000_000_000,
            max_original_bytes: 52_428_800,
            max_extract_bytes: 10_485_760,
            max_extracted_utf8_bytes: 524_288,
            max_chunks_per_version: 128,
            max_aggregate_index_bytes: 67_108_864,
            max_files: 10_000,
            max_versions: 20_000,
            max_active_uploads: 3,
            max_upload_bytes_per_day: 524_288_000,
            max_chat_attachments: 5,
            max_folder_depth: 16,
            trash_retention_days: 30,
            max_processing_jobs_per_day: 10,
            max_class_a_ops_per_day: 10_000,
            max_class_b_ops_per_day: 50_000,
          },
        },
      }),
    );
    await page.route("**/api/files/health-check", (route) =>
      route.fulfill({ status: 200, json: { ok: true, configured: true, latency_ms: 14 } }),
    );
    await page.route("**/api/files/usage", (route) =>
      route.fulfill({ status: 200, json: { day: "2026-06-01", configured: true, enabled: true, degraded: false, storage: { committed_bytes: 0, reserved_bytes: 0, cleanup_bytes: 0, derivative_bytes: 0, total_managed_bytes: 0, limit_bytes: 8_000_000_000, file_count: 0, max_files: 10_000, version_count: 0, max_versions: 20_000, active_uploads: 0, max_active_uploads: 3 }, index: { indexed_bytes: 0, limit_bytes: 67_108_864, indexing_available: true }, today: { upload_bytes: 0, upload_bytes_limit: 524_288_000, class_a_ops: 0, class_a_ops_limit: 10_000, class_b_ops: 0, class_b_ops_limit: 50_000, processing_jobs: 0, processing_jobs_limit: 10 }, health: { last_storage_ok_at: null, last_reconcile_at: null, pending_jobs: 0, failed_jobs: 0, pending_cleanup_objects: 0, missing_versions: 0, orphan_objects: 0 }, warnings: [], dashboard_url: "https://dash.cloudflare.com/?to=/:account/r2/overview", note: "Local estimate." } }),
    );
    await page.route("**/api/files/jobs*", (route) => route.fulfill({ status: 200, json: { jobs: [] } }));
    await page.route("**/api/folders*", (route) => route.fulfill({ status: 200, json: { folders: [] } }));
    await page.route(/\/api\/files(\?.*)?$/, (route) => route.fulfill({ status: 200, json: { files: [], next_cursor: null } }));

    if (test.info().project.name === "desktop") {
      await check.click();
    } else {
      // Returning from the Cloudflare dashboard also discovers a newly bound bucket.
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    }
    await expect(page.getByRole("status").filter({ hasText: /Storage reachable/ })).toBeVisible({ timeout: 20_000 });
    await page.getByRole("link", { name: "Open Files" }).click();
    await expect(page).toHaveURL(/\/files$/);
    await expect(page.getByText("Files storage is not enabled")).toHaveCount(0);
  });

  test("a selected document stays out of the next conversation", async ({ page }) => {
    await page.route("**/api/files/capability", (route) => route.fulfill({ json: { configured: true, enabled: true } }));
    await page.route(/\/api\/files\?/, (route) => route.fulfill({ json: { files: [{
      id: FILE_ID, current_version_id: VERSION_ID, name: "private.txt", size_bytes: 20,
      detected_mime: "text/plain", mime_type: "text/plain", state: "active", processing_status: "ready",
    }] } }));
    await login(page);
    await page.goto("/chat");
    const composer = page.getByRole("textbox", { name: "Message", exact: true });
    await composer.fill("first conversation");
    await composer.press("Enter");
    await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}$/);
    await expect(page.getByRole("button", { name: "Send message" })).toBeVisible();
    await page.getByRole("button", { name: "Attach file" }).click();
    await page.getByText("private.txt", { exact: true }).click();
    await page.getByRole("button", { name: "Attach selected" }).click();
    await expect(page.getByText("private.txt", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "New conversation" }).click();
    await expect(page.getByRole("heading", { name: "New conversation" })).toBeVisible();
    await expect(page.getByText("private.txt", { exact: true })).toHaveCount(0);
    const next = page.waitForRequest("**/api/chat");
    await composer.fill("unrelated message");
    await composer.press("Enter");
    expect((await next).postDataJSON()).not.toHaveProperty("attachments");
  });

  test("paused uploads hide the empty library action and keep storage settings accessible @mobile", async ({ page }) => {
    await page.route("**/api/files/capability", (route) => route.fulfill({ json: { configured: true, enabled: false } }));
    await login(page);
    await page.goto("/files");
    await expect(page.getByText("No files yet")).toBeVisible();
    await expect(page.getByRole("button", { name: "Upload", exact: true })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Upload your first file" })).toHaveCount(0);
    await page.getByRole("link", { name: "Files & Storage (R2)" }).click();
    await expect(page.getByText("Advanced storage limits")).toBeVisible();
    await page.getByText("Advanced storage limits").click();
    await expect(page.getByLabel(/Managed storage \(GB\)/)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.goto(`/chat?project=${FOLDER_ID}`);
    await expect(page.getByRole("link", { name: /Enable processing in Settings/ })).toHaveAttribute("href", "/settings?tab=Integrations");
    await page.getByRole("textbox", { name: "Message", exact: true }).fill("use project files");
    await expect(page.getByRole("button", { name: "Send message" })).toBeDisabled();
  });

  test("renders full Files library, folder navigation, safe preview, details drawer, and Settings usage when configured", async ({ page }) => {
    const nowIso = new Date().toISOString();

    await page.route("**/api/files/capability", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          configured: true,
          enabled: true,
          available: true,
          degraded: false,
          ai_conversion_available: true,
          indexing_available: true,
          last_storage_ok_at: nowIso,
          limits: {
            max_storage_bytes: 8_000_000_000,
            max_original_bytes: 52_428_800,
            max_extract_bytes: 10_485_760,
            max_extracted_utf8_bytes: 524_288,
            max_chunks_per_version: 128,
            max_aggregate_index_bytes: 67_108_864,
            max_files: 10_000,
            max_versions: 20_000,
            max_active_uploads: 3,
            max_upload_bytes_per_day: 524_288_000,
            max_chat_attachments: 5,
            max_folder_depth: 16,
            trash_retention_days: 30,
            max_processing_jobs_per_day: 10,
            max_class_a_ops_per_day: 10_000,
            max_class_b_ops_per_day: 50_000,
          },
        }),
      }),
    );

    await page.route("**/api/files/usage", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          day: nowIso.slice(0, 10),
          configured: true,
          enabled: true,
          degraded: false,
          storage: {
            committed_bytes: 2048,
            reserved_bytes: 0,
            cleanup_bytes: 0,
            derivative_bytes: 512,
            total_managed_bytes: 2560,
            limit_bytes: 8_000_000_000,
            file_count: 1,
            max_files: 10_000,
            version_count: 1,
            max_versions: 20_000,
            active_uploads: 0,
            max_active_uploads: 3,
          },
          index: { indexed_bytes: 512, limit_bytes: 67_108_864, indexing_available: true },
          today: {
            upload_bytes: 2048,
            upload_bytes_limit: 524_288_000,
            class_a_ops: 3,
            class_a_ops_limit: 10_000,
            class_b_ops: 5,
            class_b_ops_limit: 50_000,
            processing_jobs: 1,
            processing_jobs_limit: 10,
          },
          health: {
            last_storage_ok_at: nowIso,
            last_reconcile_at: nowIso,
            pending_jobs: 0,
            failed_jobs: 0,
            pending_cleanup_objects: 0,
            missing_versions: 0,
            orphan_objects: 0,
          },
          warnings: [],
          dashboard_url: "https://dash.cloudflare.com/?to=/:account/r2/overview",
          note: "Local estimate only.",
        }),
      }),
    );

    await page.route("**/api/files/jobs*", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ jobs: [] }) }),
    );

    await page.route("**/api/folders*", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          folders: [
            {
              id: FOLDER_ID,
              parent_id: null,
              name: "Specifications",
              revision: 1,
              file_count: 1,
              subfolder_count: 0,
              created_at: nowIso,
              updated_at: nowIso,
            },
          ],
        }),
      }),
    );

    const sampleFile = {
      id: FILE_ID,
      folder_id: null,
      name: "architecture.md",
      description: "Core architecture overview",
      favorite: true,
      current_version_id: VERSION_ID,
      state: "active",
      revision: 1,
      size_bytes: 2048,
      mime_type: "text/markdown",
      preview_kind: "markdown",
      processing_status: "ready",
      link_count: 2,
      created_at: nowIso,
      updated_at: nowIso,
      trashed_at: null,
    };

    await page.route(new RegExp(`/api/files/${FILE_ID}/preview`), (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          preview: {
            file_id: FILE_ID,
            version_id: VERSION_ID,
            name: "architecture.md",
            mime_type: "text/markdown",
            preview_kind: "markdown",
            available: true,
            truncated: false,
            text: "# Architecture\nPrivate R2 storage for Talorys.",
          },
        }),
      }),
    );

    await page.route(new RegExp(`/api/files/${FILE_ID}/versions`), (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          versions: [
            {
              id: VERSION_ID,
              file_id: FILE_ID,
              version_number: 1,
              size_bytes: 2048,
              declared_mime: "text/markdown",
              detected_mime: "text/markdown",
              sha256: "a".repeat(64),
              state: "ready",
              is_current: true,
              pinned_reference_count: 1,
              processing_status: "ready",
              created_at: nowIso,
            },
          ],
        }),
      }),
    );

    await page.route(new RegExp(`/api/files/${FILE_ID}/links`), (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ links: [], total: 0, limit: 50, offset: 0 }),
      }),
    );

    await page.route(new RegExp(`/api/files/${FILE_ID}(\\?.*)?$`), (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          file: {
            ...sampleFile,
            current_version: {
              id: VERSION_ID,
              file_id: FILE_ID,
              version_number: 1,
              size_bytes: 2048,
              declared_mime: "text/markdown",
              detected_mime: "text/markdown",
              sha256: "a".repeat(64),
              state: "ready",
              is_current: true,
              pinned_reference_count: 1,
              processing_status: "ready",
              created_at: nowIso,
            },
            processing: {
              version_id: VERSION_ID,
              status: "ready",
              active_generation: 1,
              pending_generation: null,
              converter: "native:utf8",
              truncated: false,
              truncation_reason: null,
              diagnostic: null,
              indexed_bytes: 512,
              chunk_count: 2,
              processed_at: nowIso,
              updated_at: nowIso,
            },
            folder_path: [],
            link_summary: { total: 2, tasks: 1, projects: 1, notes: 0, messages: 0 },
          },
        }),
      }),
    );

    await page.route(/\/api\/files(\?.*)?$/, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ files: [sampleFile], next_cursor: null }),
      }),
    );

    await login(page);

    // Sidebar now includes Files
    const nav = page.getByRole("navigation", { name: "Main" }).first();
    await nav.getByRole("link", { name: "Files" }).click();
    await expect(page).toHaveURL(/\/files/);
    await expect(page.getByRole("heading", { name: "Files", exact: true })).toBeVisible();
    await expect(page.getByText("Specifications")).toBeVisible();
    await expect(page.getByText("architecture.md")).toBeVisible();

    // Open file details drawer
    await page.getByText("architecture.md").first().click();
    await expect(page.getByText("Core architecture overview")).toBeVisible();

    // Settings -> Integrations shows configured storage usage meter & complete backup controls
    await page.goto("/settings?tab=Integrations");
    await expect(page.getByText("Files & Storage (R2)")).toBeVisible();
    await expect(page.getByRole("button", { name: "Check storage" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Export Files backup" })).toBeVisible();

    await expect(page.getByText(/Last successful access/)).toBeVisible();
    const limits = page.locator("details").filter({ hasText: "Advanced storage limits" });
    await limits.locator("summary").click();
    const storage = limits.getByLabel(/Managed storage/);
    const ops = limits.getByLabel(/Class A operations/);
    await storage.fill("4.5");
    await ops.fill("250");
    await limits.getByRole("button", { name: "Save" }).click();
    await expect(ops).toBeFocused();
    await ops.fill("5000");
    await limits.getByLabel(/Class B operations/).fill("2000");
    await limits.getByLabel(/Extractions per day/).fill("0");
    const save = limits.getByRole("button", { name: "Save" });
    await save.click();
    await expect(save).toBeDisabled();
    await expect(limits.getByRole("button", { name: "Restore defaults" })).toBeEnabled();
    await page.reload();
    await limits.locator("summary").click();
    await expect(storage).toHaveValue("4.5");
    await expect(ops).toHaveValue("5000");
    await expect(limits.getByLabel(/Class B operations/)).toHaveValue("2000");
    await expect(limits.getByLabel(/Extractions per day/)).toHaveValue("0");
    await limits.getByRole("button", { name: "Restore defaults" }).click();
    await save.click();
    await expect(storage).toHaveValue("8");
    await expect(save).toBeDisabled();

    const allowUploads = page.getByRole("switch", { name: "Allow new uploads & processing" });
    await expect(allowUploads).toBeChecked();
    await allowUploads.click();
    await expect(allowUploads).not.toBeChecked();
    const choose = page.getByRole("button", { name: "Choose files manifest" });
    const importChooser = page.waitForEvent("filechooser");
    await choose.click();
    await (await importChooser).setFiles({ name: "full.json", mimeType: "application/json", buffer: Buffer.from('{"metadata_only":false}') });
    await expect(page.getByRole("button", { name: "Restore metadata only" })).toBeDisabled();
    await expect(page.getByText(/Enable uploads above/)).toBeVisible();
    const metadataChooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "full.json" }).click();
    await (await metadataChooser).setFiles({ name: "metadata.json", mimeType: "application/json", buffer: Buffer.from('{"metadata_only":true}') });
    await expect(page.getByRole("button", { name: "Restore metadata only" })).toBeEnabled();
    await expect(page.getByRole("button", { name: "Restore with binary files" })).toBeDisabled();
    await allowUploads.click();
    await expect(allowUploads).toBeChecked();
    const autoExtract = page.getByRole("switch", { name: "Automatically extract text from new uploads" });
    await expect(autoExtract).not.toBeChecked();
    await autoExtract.click();
    await expect(autoExtract).toBeChecked();
    await page.reload();
    await expect(autoExtract).toBeChecked();
    await autoExtract.click();
    await expect(autoExtract).not.toBeChecked();

    // A partial restore reports failures and leaves the manifest selected for a retry.
    await page.route("**/api/files/backup/import/manifest", (route) =>
      route.fulfill({ json: { imported: {
        files_imported: 2,
        versions_reused: 1,
        versions_awaiting_binary: 1,
        awaiting_version_ids: [VERSION_ID],
        conflicts: [{ version_id: "conflict", reason: "immutable_version_collision" }],
      } } }),
    );
    await page.route(`**/api/files/backup/import/objects/${VERSION_ID}`, (route) => route.fulfill({ status: 400 }));
    const manifestChooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Choose files manifest" }).click();
    await (await manifestChooser).setFiles({ name: "manifest.json", mimeType: "application/json", buffer: Buffer.from("{}") });
    const binaryChooser = page.waitForEvent("filechooser");
    const restore = page.getByRole("button", { name: "Restore with binary files" });
    await restore.click();
    await (await binaryChooser).setFiles({ name: `${VERSION_ID}.bin`, mimeType: "application/octet-stream", buffer: Buffer.from("bad") });
    const statusBox = page.getByRole("main").getByRole("status").filter({ hasText: /Still missing: 1\. Failed uploads: 1\. Conflicts: 1/ });
    await expect(statusBox).toBeVisible();
    await expect(statusBox).toContainText(/partial/i);
    await expect(restore).toBeEnabled();
  });

  test("Files page fits viewport cleanly on mobile @mobile", async ({ page, isMobile }) => {
    test.skip(!isMobile, "mobile only");
    await login(page);
    await page.goto("/files");
    await expect(page.getByRole("heading", { name: "Files", exact: true })).toBeVisible();
    const width = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(width).toBeLessThanOrEqual(page.viewportSize()!.width);
  });
});

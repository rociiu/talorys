import { expect, type Page, test } from "@playwright/test";

const PASSWORD = process.env.TALORYS_DEV_PASSWORD || "talorys-dev-password";

async function login(page: Page) {
  await page.goto("/");
  await page.getByPlaceholder("Owner password").fill(PASSWORD);
  await page.getByRole("button", { name: "Unlock" }).click();
  await expect(page.getByRole("heading", { name: /Good (morning|afternoon|evening)/ })).toBeVisible();
  await page.goto("/chat");
  await expect(page.getByText("What would you like to do today?")).toBeVisible();
}

test.describe("Talorys owner experience", () => {
  test("login rejects a wrong password and has no signup", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Talorys", exact: true })).toBeVisible();
    await expect(page.getByText(/sign ?up|register|create account/i)).toHaveCount(0);
    await page.getByPlaceholder("Owner password").fill("definitely-wrong-1");
    await page.getByRole("button", { name: "Unlock" }).click();
    await expect(page.getByRole("alert")).toContainText("Incorrect password");
  });

  test("chat streams a reply, shows tool activity and persists across reloads", async ({ page }) => {
    await login(page);
    await page.getByRole("textbox", { name: "Message", exact: true }).fill("add task e2e review the roadmap");
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}$/);
    await expect(page.getByLabel("Actions taken").getByText(/Adding task/)).toBeVisible();
    await expect(page.locator("section .overflow-y-auto").getByText('Added the task "e2e review the roadmap".')).toBeVisible();
    await page.reload();
    await expect(page.locator("section .overflow-y-auto").getByText('Added the task "e2e review the roadmap".')).toBeVisible();
    await expect(page.getByRole("heading", { name: "add task e2e review the roadmap" })).toBeVisible();
  });

  test("the first message of a new chat shows once while the reply streams @mobile", async ({ page }) => {
    await login(page);
    const text = "tell me something about e2e duplicate bubbles";
    const loaded = page.waitForResponse((r) => /\/api\/conversations\/[0-9a-f-]{36}$/.test(r.url()));
    await page.getByRole("textbox", { name: "Message", exact: true }).fill(text);
    await page.keyboard.press("Enter");
    // The saved conversation loads mid-stream and already contains the owner's message.
    await loaded;
    const bubbles = page.locator("section .overflow-y-auto").getByText(text, { exact: true });
    await expect(page.getByRole("button", { name: "Stop generating" })).toBeVisible();
    // Count once rather than retrying: the duplicate only lasts until the reply finishes.
    expect(await bubbles.count()).toBe(1);
    await expect(page.getByRole("button", { name: "Send message" })).toBeVisible();
    await expect(bubbles).toHaveCount(1);
  });

  test("deleting through chat waits for the owner to approve the exact task", async ({ page }) => {
    await login(page);
    const composer = page.getByRole("textbox", { name: "Message", exact: true });
    await composer.fill("add task e2e approve-me");
    await page.keyboard.press("Enter");
    await expect(page.locator("section .overflow-y-auto").getByText('Added the task "e2e approve-me".')).toBeVisible();
    // The reply text lands before the turn finishes; the composer ignores Enter until it does.
    await expect(page.getByRole("button", { name: "Send message" })).toBeVisible();
    await composer.fill("delete task e2e approve-me");
    await page.keyboard.press("Enter");
    const card = page.getByRole("group", { name: "Approval needed" });
    await expect(card.getByText("Delete task “e2e approve-me”?")).toBeVisible();
    await expect(page.locator("section .overflow-y-auto").getByText(`I've asked to delete "e2e approve-me". Approve it above if you want it gone.`)).toBeVisible();
    // The card survives a reload and nothing has been deleted yet.
    await page.reload();
    await expect(card.getByText("Delete task “e2e approve-me”?")).toBeVisible();
    await card.getByRole("button", { name: "Approve" }).click();
    await expect(page.getByText(/Delete task “e2e approve-me” · Approved and done/)).toBeVisible();
    await page.getByRole("link", { name: "Tasks" }).first().click();
    await expect(page.getByText("e2e approve-me")).toHaveCount(0);
  });

  test("a proposed note rewrite shows the exact new text before approval", async ({ page }) => {
    await login(page);
    await page.getByRole("link", { name: "Notes" }).first().click();
    await page.getByRole("button", { name: "New note" }).click();
    await page.getByLabel("Note title").fill("e2e Rewrite me");
    await page.getByLabel("Note content").fill("Original packing list");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    const noteUrl = page.url();
    const noteId = new URL(noteUrl).pathname.split("/").pop();
    await page.getByRole("link", { name: "Chat" }).first().click();
    await page.getByRole("textbox", { name: "Message", exact: true }).fill(`rewrite note ${noteId} as: Only the charger now`);
    await page.keyboard.press("Enter");
    const card = page.getByRole("group", { name: "Approval needed" });
    await expect(card.getByText("Rewrite note “e2e Rewrite me” (21 → 20 characters)?")).toBeVisible();
    await expect(card.getByRole("region", { name: "Proposed text" })).toHaveText("Only the charger now");
    await card.getByRole("button", { name: "Approve" }).click();
    await expect(page.getByText(/Rewrite note “e2e Rewrite me” .* · Approved and done/)).toBeVisible();
    await page.goto(noteUrl);
    await expect(page.getByRole("textbox", { name: "Note content" })).toHaveValue("Only the charger now");
  });

  test("conversations can be renamed and deleted", async ({ page }) => {
    await login(page);
    await page.getByRole("textbox", { name: "Message", exact: true }).fill("list tasks");
    await page.keyboard.press("Enter");
    await expect(page.getByText(/open tasks|no open tasks/i).first()).toBeVisible();
    const sidebar = page.getByRole("navigation", { name: "Conversations" });
    await sidebar.getByRole("button", { name: "Options for list tasks" }).first().click();
    await page.getByRole("button", { name: "Rename" }).click();
    await page.getByLabel("Title").fill("Renamed by e2e");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(sidebar.getByText("Renamed by e2e")).toBeVisible();
    await sidebar.getByRole("button", { name: "Options for Renamed by e2e" }).click();
    await page.getByRole("button", { name: "Delete" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
    await expect(sidebar.getByText("Renamed by e2e")).toHaveCount(0);
  });

  test("tasks can be added, completed and edited without AI", async ({ page }) => {
    await login(page);
    await page.getByRole("link", { name: "Tasks" }).first().click();
    await page.getByLabel("New task title").fill("e2e water the plants");
    await page.getByRole("button", { name: "Add task" }).click();
    await expect(page.getByText("e2e water the plants")).toBeVisible();
    await page.getByRole("button", { name: "Complete “e2e water the plants”" }).click();
    await page.getByRole("tab", { name: /completed/i }).click();
    await expect(page.getByText("e2e water the plants")).toBeVisible();
    await page.getByText("e2e water the plants").click();
    await page.getByLabel("Title").fill("e2e water the plants twice");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("e2e water the plants twice")).toBeVisible();
    await page.getByText("e2e water the plants twice").click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
    await expect(page.getByRole("dialog")).toContainText("“e2e water the plants twice” will be permanently deleted.");
    await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
    await expect(page.getByText("e2e water the plants twice")).toHaveCount(0);
  });

  test("memories can be added, searched, edited and deleted", async ({ page }) => {
    await login(page);
    await page.getByRole("link", { name: "Memory" }).first().click();
    await page.getByRole("button", { name: "Add memory" }).click();
    await page.getByLabel("What should Talorys remember?").fill("Enjoys e2e jazz on Sundays");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByText("Enjoys e2e jazz on Sundays")).toBeVisible();
    await page.getByLabel("Search memories").fill("jazz");
    await expect(page.getByText("Enjoys e2e jazz on Sundays")).toBeVisible();
    await page.getByRole("button", { name: "Delete memory" }).first().click();
    await page.getByRole("button", { name: "Forget" }).click();
    await expect(page.getByText("Enjoys e2e jazz on Sundays")).toHaveCount(0);
  });

  test("memory history asks before making a replaced fact past and keeps it as history", async ({ page }) => {
    await login(page);
    await page.getByRole("link", { name: "Memory" }).first().click();
    const add = async (content: string) => {
      await page.getByRole("button", { name: "Add memory" }).click();
      await page.getByLabel("What should Talorys remember?").fill(content);
      await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
    };
    await add("I own a Volkswagen history-e2e");
    await add("I sold my Volkswagen history-e2e and bought a Tesla");
    const conflicts = page.getByRole("region", { name: "Possible conflicts" });
    await expect(conflicts).toContainText("I own a Volkswagen history-e2e");
    await conflicts.getByRole("button", { name: "Mark older as past" }).click();
    await expect(conflicts).toHaveCount(0);
    await page.getByRole("tab", { name: /Historical/ }).click();
    const old = page.getByRole("listitem").filter({ hasText: "I own a Volkswagen history-e2e" });
    await expect(old.getByText("Past")).toBeVisible();
    await old.getByRole("button", { name: "Replaced by a newer memory" }).click();
    const history = page.getByRole("dialog");
    await expect(history).toContainText("Current");
    await expect(history).toContainText("I sold my Volkswagen history-e2e and bought a Tesla");
    await expect(history).toContainText("Previously");
    await history.getByRole("button", { name: "Close" }).click();

    await page.getByRole("tab", { name: /All/ }).click();
    await add("I live in Lima history-e2e");
    await add("I live in Quito history-e2e");
    await expect(conflicts).toContainText("I live in Lima history-e2e");
    await conflicts.getByRole("button", { name: "Keep both" }).click();
    await expect(conflicts).toHaveCount(0);
  });

  test("notes support Markdown editing and search", async ({ page }) => {
    await login(page);
    await page.getByRole("link", { name: "Notes" }).first().click();
    await page.getByRole("button", { name: "New note" }).click();
    await page.getByLabel("Note title").fill("e2e Packing list");
    await page.getByLabel("Note content").fill("## Bring\n- passport\n- charger");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("button", { name: "Preview" }).click();
    await expect(page.getByRole("heading", { name: "Bring" })).toBeVisible();
    await page.getByLabel("Search notes").fill("passport");
    await expect(page.getByRole("button", { name: /e2e Packing list/ })).toBeVisible();
  });

  test("note autosave settles and edits survive switching notes", async ({ page }) => {
    await login(page);
    await page.getByRole("link", { name: "Notes" }).first().click();
    await page.getByRole("button", { name: "New note" }).click();
    // A title with surrounding spaces is stored trimmed; autosave must not loop.
    await page.getByLabel("Note title").fill("  e2e Spaced title  ");
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();
    let patches = 0;
    page.on("request", (r) => {
      if (r.method() === "PATCH" && r.url().includes("/api/notes/")) patches++;
    });
    await page.waitForTimeout(2500);
    expect(patches).toBe(0);

    // Typing then switching notes immediately (before autosave fires) keeps the edit.
    await page.getByRole("button", { name: "New note" }).click();
    await expect(page.getByLabel("Note title")).toHaveValue("Untitled");
    await page.getByLabel("Note title").fill("e2e Quick switch");
    await page.getByRole("button", { name: /e2e Spaced title/ }).click();
    await expect(page.getByRole("button", { name: /e2e Quick switch/ })).toBeVisible();
  });

  test("a stale note rename preserves the draft and shows the saved version", async ({ page }) => {
    await login(page);
    await page.goto("/notes");
    await page.getByRole("button", { name: "New note" }).click();
    await expect(page.getByLabel("Note title")).toHaveValue("Untitled");
    const path = `/api${new URL(page.url()).pathname}`;
    const other = await page.request.patch(path, {
      headers: { "x-talorys-request": "1" }, data: { content: "Newer server content" },
    });
    expect(other.ok()).toBe(true);
    await page.getByLabel("Note title").fill("My unsaved title");
    await page.getByText("View saved version", { exact: false }).click();
    await expect(page.getByText("Newer server content", { exact: true })).toBeVisible();
    await expect(page.getByText("My unsaved title", { exact: true })).toBeVisible();
    expect(await warnsBeforeUnload(page)).toBe(true);
    await page.getByRole("button", { name: "Discard draft" }).click();
    await expect(page.getByLabel("Note title")).toHaveValue("Untitled");
    expect(await warnsBeforeUnload(page)).toBe(false);
    expect((await (await page.request.get(path)).json()).note.content).toBe("Newer server content");
  });

  test("a deleted project and a second conflicting edit keep the latest draft protected", async ({ page }) => {
    await login(page);
    const headers = { "x-talorys-request": "1" };
    const { project } = await (await page.request.post("/api/projects", { headers, data: { name: "Temporary" } })).json();
    const { note } = await (await page.request.post("/api/notes", {
      headers, data: { title: "Conflict project", project_id: project.id },
    })).json();
    const path = `/api/notes/${note.id}`;
    await page.goto(`/notes/${note.id}?edit=1`);
    const title = page.getByLabel("Note title");
    await expect(title).toHaveValue(note.title);
    expect((await page.request.delete(`/api/projects/${project.id}`, { headers })).ok()).toBe(true);
    const afterProjectDelete = (await (await page.request.get(path)).json()).note;
    expect(afterProjectDelete.revision).toBeGreaterThan(note.revision);
    const revisions: number[] = [];
    page.on("request", (r) => {
      if (r.method() === "PATCH" && r.url().endsWith(path)) revisions.push(r.postDataJSON().expected_revision);
    });
    await title.fill("First draft");
    expect(await warnsBeforeUnload(page)).toBe(true);
    const restore = page.getByRole("button", { name: "Restore draft" });
    await expect(restore).toBeEnabled();
    expect(await warnsBeforeUnload(page)).toBe(true);
    await page.getByRole("link", { name: "Tasks", exact: true }).first().click();
    await expect(restore).toHaveCount(0);
    expect(await warnsBeforeUnload(page)).toBe(true);
    await page.goBack();
    await expect(restore).toBeEnabled();
    await expect(page.getByText("First draft", { exact: true })).toBeVisible();
    const concurrent = await page.request.patch(path, { headers, data: { content: "Concurrent text" } });
    expect(concurrent.ok()).toBe(true);
    const afterConcurrent = (await concurrent.json()).note;
    expect(afterConcurrent.revision).toBeGreaterThan(afterProjectDelete.revision);
    await page.keyboard.press("Control+s");
    expect(revisions).toEqual([note.revision]);
    await restore.click();
    await title.fill("Latest draft");
    await expect(restore).toBeEnabled();
    await expect(page.getByText("Latest draft", { exact: true })).toBeVisible();
    expect(await warnsBeforeUnload(page)).toBe(true);
    expect(revisions).toEqual([note.revision, afterProjectDelete.revision]);
    await restore.click();
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();
    expect(revisions).toEqual([note.revision, afterProjectDelete.revision, afterConcurrent.revision]);
    expect(await warnsBeforeUnload(page)).toBe(false);
    expect((await (await page.request.get(path)).json()).note).toMatchObject({ title: "Latest draft", project_id: null });
  });

  test("deleting and restoring a note from backup triggers conflict recovery instead of overwriting", async ({ page }) => {
    await login(page);
    const headers = { "x-talorys-request": "1" };
    const { note } = await (await page.request.post("/api/notes", {
      headers, data: { title: "Backup ABA note", content: "Original v1" },
    })).json();
    const path = `/api/notes/${note.id}`;

    // Open the note in the editor while it is at its original revision.
    await page.goto(`/notes/${note.id}?edit=1`);
    const content = page.getByLabel("Note content");
    await expect(content).toHaveValue("Original v1");

    // Another session updates the note, exports a backup, deletes the note, and restores it.
    expect((await page.request.patch(path, { headers, data: { content: "Restored server v2" } })).ok()).toBe(true);
    const backup = await (await page.request.get("/api/export")).json();
    expect((await page.request.delete(path, { headers })).ok()).toBe(true);
    expect((await page.request.post("/api/import", { headers, data: backup })).ok()).toBe(true);

    // Stale editor edits the note; server must reject with 409 and preserve both copies.
    await content.fill("Local stale edit");
    const restore = page.getByRole("button", { name: "Restore draft" });
    await expect(restore).toBeEnabled();
    await expect(content).toHaveValue("Local stale edit");
    await page.getByText("View saved version", { exact: false }).click();
    await expect(page.getByText("Restored server v2", { exact: true })).toBeVisible();
    expect(await warnsBeforeUnload(page)).toBe(true);

    // Restoring saves cleanly on top of the restored revision.
    await restore.click();
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();
    expect(await warnsBeforeUnload(page)).toBe(false);
    expect((await (await page.request.get(path)).json()).note.content).toBe("Local stale edit");
  });

  test("rapid return during a conflicting navigation save keeps the latest draft", async ({ page }) => {
    await login(page);
    await page.goto("/notes");
    await page.getByRole("button", { name: "New note" }).click();
    const title = page.getByLabel("Note title");
    await expect(title).toHaveValue("Untitled");
    const path = `/api${new URL(page.url()).pathname}`;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const writes: string[] = [];
    await page.route(`**${path}`, async (route) => {
      if (route.request().method() === "PATCH") {
        writes.push(route.request().postDataJSON().title);
        if (writes.length === 1) await gate;
      }
      await route.continue();
    });
    await title.fill("First queued title");
    await expect.poll(() => writes.length).toBe(1);
    try {
      await title.fill("Latest queued title");
      const other = await page.request.patch(path, {
        headers: { "x-talorys-request": "1" }, data: { content: "Another device" },
      });
      expect(other.ok()).toBe(true);
      await page.getByRole("link", { name: "Tasks", exact: true }).first().click();
      await expect(title).toHaveCount(0);
      expect(await warnsBeforeUnload(page)).toBe(true);
      await page.goBack();
    } finally {
      release();
    }
    await expect(page.getByRole("button", { name: "Restore draft" })).toBeEnabled();
    await expect(page.getByText("Latest queued title", { exact: true })).toBeVisible();
    expect(await warnsBeforeUnload(page)).toBe(true);
    await page.clock.install();
    await page.clock.fastForward(65_000);
    expect(writes).toEqual(["First queued title", "Latest queued title"]);
    expect((await (await page.request.get(path)).json()).note.content).toBe("Another device");
    await page.getByRole("button", { name: "Discard draft" }).click();
    expect(await warnsBeforeUnload(page)).toBe(false);
  });

  test("reverting a note during a save survives switching notes", async ({ page }) => {
    await login(page);
    await page.getByRole("link", { name: "Notes" }).first().click();
    await page.getByRole("button", { name: "New note" }).click();
    const title = page.getByLabel("Note title");
    await title.fill("e2e Before revert");
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();

    const notePath = new URL(page.url()).pathname;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    await page.route(`**/api${notePath}`, async (route) => {
      if (route.request().method() === "PATCH") await gate;
      await route.continue();
    });
    const started = page.waitForRequest((r) => r.method() === "PATCH" && r.url().endsWith(notePath));
    await title.fill("e2e Temporary edit");
    await started;
    await title.fill("e2e Before revert");
    const restored = page.waitForResponse(
      (r) => r.url().endsWith(notePath) && r.request().method() === "PATCH" &&
        r.request().postDataJSON().title === "e2e Before revert",
      { timeout: 5000 },
    );
    try {
      await page.getByRole("button", { name: "New note" }).click();
      await expect(title).toHaveValue("Untitled");
    } finally {
      release();
    }
    expect((await restored).ok()).toBe(true);
    await page.goto(notePath);
    await expect(title).toHaveValue("e2e Before revert");
  });

  test("note saves stay ordered when leaving during autosave", async ({ page }) => {
    await login(page);
    await page.getByRole("link", { name: "Notes" }).first().click();
    await page.getByRole("button", { name: "New note" }).click();

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => (releaseFirst = resolve));
    let firstStarted!: () => void;
    const firstSave = new Promise<void>((resolve) => (firstStarted = resolve));
    let secondSent!: () => void;
    const secondSave = new Promise<void>((resolve) => (secondSent = resolve));
    let patches = 0;
    await page.route("**/api/notes/*", async (route) => {
      if (route.request().method() !== "PATCH") return route.continue();
      patches++;
      if (patches === 1) {
        firstStarted();
        await firstGate;
      } else if (patches === 2) {
        secondSent();
      }
      await route.continue();
    });

    const title = page.getByLabel("Note title");
    await title.fill("e2e Ordered save");
    await firstSave;
    await title.fill("e2e Ordered save latest");
    await page.getByRole("button", { name: "New note" }).click();
    await Promise.race([secondSave, page.waitForTimeout(250)]);
    releaseFirst();

    const latest = page.getByRole("button", { name: /e2e Ordered save latest/ });
    await expect(latest).toBeVisible();
    await latest.click();
    await expect(page.getByLabel("Note title")).toHaveValue("e2e Ordered save latest");
  });

  async function leaveUnsavedDraft(page: Page, original: string) {
    await login(page);
    await page.getByRole("link", { name: "Notes" }).first().click();
    await page.getByRole("button", { name: "New note" }).click();
    const title = page.getByLabel("Note title");
    await title.fill(original);
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();

    const path = new URL(page.url()).pathname;
    const failed = page.waitForEvent("requestfailed", (r) => r.method() === "PATCH" && r.url().endsWith(path));
    await page.route(`**/api${path}`, (route) =>
      route.request().method() === "PATCH" ? route.abort() : route.continue(),
    );
    await title.fill("e2e Recovered title");
    await page.getByLabel("Note content").fill("My unsaved text");
    await page.getByRole("link", { name: "Tasks", exact: true }).first().click();
    await failed;
    await expect(page.getByRole("status").filter({ hasText: "Couldn't save" })).toBeVisible();
    await page.unroute(`**/api${path}`);
  }

  async function refocusWithStaleSession(page: Page) {
    // Advance Date.now past the session stale time without waiting a minute.
    await page.clock.setFixedTime(new Date(Date.now() + 65_000));
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  }

  function warnsBeforeUnload(page: Page) {
    return page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
  }

  test("a failed navigation save survives a session refresh failure and retry", async ({ page }) => {
    await leaveUnsavedDraft(page, "e2e Original draft");
    let attempts = 0;
    await page.route("**/api/auth/session", (route) => {
      attempts++;
      return route.abort();
    });
    await refocusWithStaleSession(page);
    const retry = page.getByRole("button", { name: "Retry", exact: true });
    await expect(retry).toBeVisible();
    expect(attempts).toBe(2);
    expect.soft(await warnsBeforeUnload(page)).toBe(true);
    await page.unroute("**/api/auth/session");
    await retry.click();

    const title = page.getByLabel("Note title");
    await page.getByRole("link", { name: "Notes" }).first().click();
    await page.getByRole("button", { name: /e2e Original draft/ }).click();
    const restore = page.getByRole("button", { name: "Restore draft" });
    await expect(restore).toBeVisible();
    await restore.click();
    await expect(title).toHaveValue("e2e Recovered title");
    await expect(page.getByLabel("Note content")).toHaveValue("My unsaved text");
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();
    expect(await warnsBeforeUnload(page)).toBe(false);
    await page.reload();
    await expect(title).toHaveValue("e2e Recovered title");
    await expect(page.getByRole("main").locator("section").getByText("My unsaved text", { exact: true })).toBeVisible();
  });

  for (const reason of ["sign-out", "session expiry"] as const) {
    test(`a failed navigation save is cleared on ${reason}`, async ({ page }) => {
      const original = `e2e draft before ${reason}`;
      await leaveUnsavedDraft(page, original);
      expect(await warnsBeforeUnload(page)).toBe(true);
      if (reason === "sign-out") {
        await page.getByRole("button", { name: "Lock", exact: true }).first().click();
      } else {
        await page.context().clearCookies();
        await refocusWithStaleSession(page);
      }
      const password = page.getByPlaceholder("Owner password");
      await expect(password).toBeVisible();
      expect(await warnsBeforeUnload(page)).toBe(false);
      // Unlock in the same tab so a reload cannot mask a leaked draft.
      await password.fill(PASSWORD);
      await page.getByRole("button", { name: "Unlock" }).click();
      await page.getByRole("link", { name: "Notes" }).first().click();
      await page.getByRole("button", { name: new RegExp(original) }).click();
      await expect(page.getByLabel("Note title")).toHaveValue(original);
      await expect(page.getByRole("button", { name: "Restore draft" })).toHaveCount(0);
    });
  }

  test("notes support todos that can be toggled", async ({ page }) => {
    await login(page);
    await page.getByRole("link", { name: "Notes" }).first().click();
    await page.getByRole("button", { name: "New note" }).click();
    await page.getByLabel("Note title").fill("e2e Errands");
    const editor = page.getByLabel("Note content");
    await editor.click();
    await page.getByRole("button", { name: "Add todo" }).click();
    await page.keyboard.type("buy milk");
    await page.keyboard.press("Enter");
    await page.keyboard.type("call mom");
    await expect(editor).toHaveValue("- [ ] buy milk\n- [ ] call mom");
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(editor).toHaveValue("- [ ] buy milk\n- [x] call mom");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Tab");
    await expect(editor).not.toBeFocused();
    await page.screenshot({ path: "test-results/notes-writer.png" });
    await page.getByRole("button", { name: "Preview" }).click();
    await page.getByRole("checkbox", { name: "Mark as done" }).click();
    await expect(page.getByRole("checkbox", { name: "Mark as not done" })).toHaveCount(2);
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: /e2e Errands.*2\/2/ })).toBeVisible();
  });

  test("note tasks follow Markdown code and blockquote semantics", async ({ page }) => {
    await login(page);
    await page.getByRole("link", { name: "Notes" }).first().click();
    await page.getByRole("button", { name: "New note" }).click();
    const editor = page.getByLabel("Note content");
    await editor.fill("    - [ ] code sample\n\n> - [ ] quoted task");
    await page.getByRole("button", { name: "Preview" }).click();
    await expect(page.getByRole("checkbox")).toHaveCount(1);
    await page.getByRole("checkbox", { name: "Mark as done" }).click();
    await page.getByRole("button", { name: "Write", exact: true }).click();
    await expect(editor).toHaveValue("    - [ ] code sample\n\n> - [x] quoted task");
  });

  test("automations can be scheduled, edited, paused and deleted", async ({ page }) => {
    await login(page);
    await page.getByRole("link", { name: "Automations" }).first().click();
    await page.getByRole("button", { name: "New", exact: true }).click();
    await page.getByLabel("Reminder message").fill("e2e stand up and stretch");
    await page.getByLabel("Repeat").selectOption("daily");
    await page.getByLabel("Time").fill("07:30");
    await page.getByRole("dialog").getByRole("button", { name: "Create" }).click();
    await expect(page.getByText("e2e stand up and stretch").first()).toBeVisible();
    await expect(page.getByText("Every day at 07:30")).toBeVisible();
    await page.getByRole("button", { name: /Edit e2e stand up/ }).click();
    await expect(page.getByLabel("Reminder message")).toHaveValue("e2e stand up and stretch");
    await page.getByLabel("Time").fill("08:15");
    await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("Every day at 08:15")).toBeVisible();
    await page.getByRole("switch", { name: /Pause/ }).first().click();
    await expect(page.getByText("Paused").first()).toBeVisible();
    await page.getByRole("button", { name: /Delete e2e stand up/ }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
    await expect(page.getByText("Every day at 08:15")).toHaveCount(0);
  });

  test("settings show AI limits, usage estimates and sessions", async ({ page }) => {
    await login(page);
    await page.getByRole("link", { name: "Settings" }).first().click();
    await page.getByRole("tab", { name: "AI" }).click();
    await expect(page.getByLabel("Model id")).toHaveValue("@cf/zai-org/glm-4.7-flash");
    await expect(page.getByText("Estimates, not billing data")).toBeVisible();
    await page.getByRole("tab", { name: "Security" }).click();
    await expect(page.getByText("This device", { exact: true })).toBeVisible();
    await page.getByRole("tab", { name: "Privacy" }).click();
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download backup" }).click();
    expect((await download).suggestedFilename()).toBe("talorys-backup.json");
  });

  test("the language setting is saved with the account and sets <html lang>", async ({ page }) => {
    await login(page);
    await page.getByRole("link", { name: "Settings" }).first().click();
    const language = page.getByRole("combobox", { name: "Language" });
    await expect(language).toHaveValue("system");
    await expect(language.getByRole("option", { name: "Browser default (English)" })).toHaveCount(1);
    await language.selectOption("en");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await page.reload();
    await expect(page.getByRole("combobox", { name: "Language" })).toHaveValue("en");
    await page.getByRole("combobox", { name: "Language" }).selectOption("system");
    await expect(page.getByRole("combobox", { name: "Language" })).toHaveValue("system");
  });

  test("lock signs out", async ({ page }) => {
    await login(page);
    await page.getByRole("button", { name: "Lock" }).click();
    await expect(page.getByPlaceholder("Owner password")).toBeVisible();
    await page.goto("/tasks");
    await expect(page.getByPlaceholder("Owner password")).toBeVisible();
  });

  test("mobile navigation uses a bottom bar @mobile", async ({ page, isMobile }) => {
    test.skip(!isMobile, "mobile only");
    await login(page);
    const nav = page.getByRole("navigation", { name: "Main" }).last();
    await expect(nav).toBeVisible();
    // Under 16px, iOS zooms in on focus and shoves the layout sideways (#35).
    const message = page.getByRole("textbox", { name: "Message" });
    await message.focus();
    await expect(message).toHaveCSS("font-size", "16px");
    // Focus with no on-screen keyboard keeps the bottom bar in place.
    await expect(nav).toBeVisible();
    await nav.getByRole("link", { name: "Tasks" }).click();
    await expect(page.getByRole("heading", { name: "Tasks", exact: true })).toBeVisible();
    await nav.getByRole("button", { name: "More" }).click();
    await page.getByRole("dialog", { name: "More" }).getByRole("link", { name: "Automations" }).click();
    await expect(page.getByRole("heading", { name: "Automations", exact: true })).toBeVisible();
    const width = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(width).toBeLessThanOrEqual(page.viewportSize()!.width);
  });
});

test("incomplete setup shows instructions and recovers without reloading", async ({ page }) => {
  await page.route("**/api/auth/session", route => route.fulfill({
    status: 503, json: { error: { code: "NOT_CONFIGURED", message: "Setup incomplete" } },
  }));
  await page.goto("/");
  await expect(page.getByRole("alert")).toContainText("create-talorys");
  await expect(page.getByPlaceholder("Owner password")).toHaveCount(0);
  await page.unroute("**/api/auth/session");
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.getByPlaceholder("Owner password")).toBeVisible();
});

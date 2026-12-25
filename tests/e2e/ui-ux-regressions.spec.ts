import { expect, type Page, test } from "@playwright/test";

const PASSWORD = process.env.TALORYS_DEV_PASSWORD || "talorys-dev-password";
const API_HEADERS = { "x-talorys-request": "1" };

async function login(page: Page) {
  await page.goto("/");
  await page.getByPlaceholder("Owner password").fill(PASSWORD);
  await page.getByRole("button", { name: "Unlock" }).click();
  await expect(page.getByRole("heading", { name: /Good (morning|afternoon|evening)/ })).toBeVisible();
}

test.describe("PR #142 UI/UX regressions", () => {
  test("server-side task search, quick-add navigation, all priorities, and creation failure", async ({ page }) => {
    await login(page);
    const tag = `e2e-ts-${Date.now()}`;
    const createdTaskIds: string[] = [];
    let projectId = "";

    const projRes = await page.request.post("/api/projects", {
      headers: API_HEADERS,
      data: { name: `Project ${tag}` },
    });
    expect(projRes.ok()).toBeTruthy();
    projectId = (await projRes.json()).project.id;

    try {
      const createTask = async (data: Record<string, unknown>) => {
        const res = await page.request.post("/api/tasks", { headers: API_HEADERS, data });
        expect(res.ok()).toBeTruthy();
        const task = (await res.json()).task;
        createdTaskIds.push(task.id);
        return task;
      };

      await createTask({ title: `${tag} Alpha title`, project_id: projectId });
      await createTask({ title: `${tag} Hidden match`, description: `Contains ${tag} secret_body_100%`, project_id: projectId });
      await createTask({ title: `${tag} Unrelated item`, project_id: projectId });

      // Navigate to Tasks -> Unscheduled filtered by project
      await page.goto(`/tasks?view=unscheduled&project=${encodeURIComponent(projectId)}`);
      await expect(page.getByText(`${tag} Alpha title`)).toBeVisible();
      await expect(page.getByText(`${tag} Hidden match`)).toBeVisible();
      await expect(page.getByText(`${tag} Unrelated item`)).toBeVisible();

      // Search by description including literal SQL wildcard chars (_ and %)
      const searchBox = page.getByPlaceholder("Search tasks");
      await searchBox.fill("secret_body_100%");
      await expect(page.getByText(`${tag} Hidden match`)).toBeVisible();
      await expect(page.getByText(`${tag} Alpha title`)).toHaveCount(0);
      await expect(page.getByText(`${tag} Unrelated item`)).toHaveCount(0);
      await expect(page).toHaveURL(/q=secret_body_100%25/);

      // Clear search restores full project list
      await page.getByRole("button", { name: "Clear search" }).click();
      await expect(page.getByText(`${tag} Alpha title`)).toBeVisible();
      await expect(page.getByText(`${tag} Unrelated item`)).toBeVisible();

      // Quick-add with Low priority and Tomorrow due date from Today tab -> navigates to Upcoming
      await page.goto(`/tasks?view=today&project=${encodeURIComponent(projectId)}`);
      const quickInput = page.getByLabel("New task title");
      await quickInput.click();
      await page.getByRole("button", { name: "Tomorrow" }).click();
      const prioritySelect = page.getByLabel("Priority");
      await expect(prioritySelect.locator("option")).toHaveCount(4);
      await prioritySelect.selectOption("low");
      await quickInput.fill(`${tag} Low tomorrow task`);
      const createRespPromise = page.waitForResponse((r) => r.url().endsWith("/api/tasks") && r.request().method() === "POST");
      await page.getByRole("button", { name: "Add task" }).click();
      const createResp = await createRespPromise;
      expect(createResp.ok()).toBeTruthy();
      createdTaskIds.push((await createResp.json()).task.id);

      // Should navigate automatically to Upcoming and display the task while keeping project filter
      await expect(page).toHaveURL(/view=upcoming/);
      await expect(page).toHaveURL(new RegExp(`project=${projectId}`));
      await expect(page.getByText(`${tag} Low tomorrow task`)).toBeVisible();

      // Creation failure preserves entered title
      await page.route("**/api/tasks", (route) => {
        if (route.request().method() === "POST") {
          return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "boom" }) });
        }
        return route.continue();
      });
      await quickInput.fill(`${tag} Keep draft on error`);
      await page.getByRole("button", { name: "Add task" }).click();
      await expect(page.getByRole("status").or(page.getByRole("alert")).first()).toBeVisible();
      await expect(quickInput).toHaveValue(`${tag} Keep draft on error`);
      await page.unroute("**/api/tasks");
    } finally {
      for (const id of createdTaskIds) {
        await page.request.delete(`/api/tasks/${id}`, { headers: API_HEADERS }).catch(() => {});
      }
      if (projectId) {
        await page.request.delete(`/api/projects/${projectId}`, { headers: API_HEADERS }).catch(() => {});
      }
    }
  });

  test("command palette searches older entities, isolates 'palette' cache, supports keyboard a11y, and focuses New Task", async ({ page }) => {
    await login(page);
    const tag = `e2e-cp-${Date.now()}`;
    const projectIds: string[] = [];
    const noteIds: string[] = [];

    try {
      // Seed 10 projects and 10 notes so the oldest items sit beyond any naive 8-item slice
      for (let i = 1; i <= 10; i++) {
        const pRes = await page.request.post("/api/projects", {
          headers: API_HEADERS,
          data: { name: i === 1 ? `${tag} First Classic Project` : `${tag} Filler Project ${i}` },
        });
        expect(pRes.ok()).toBeTruthy();
        projectIds.push((await pRes.json()).project.id);

        const nRes = await page.request.post("/api/notes", {
          headers: API_HEADERS,
          data: { title: i === 1 ? `${tag} First Classic Note` : `${tag} Filler Note ${i}`, content: `Body ${i}` },
        });
        expect(nRes.ok()).toBeTruthy();
        noteIds.push((await nRes.json()).note.id);
      }

      // Searching literal 'palette' in Notes must not corrupt the Command Palette unfiltered cache
      await page.goto("/notes");
      await page.getByPlaceholder("Search notes").fill("palette");
      await expect(page.getByText(`${tag} Filler Note 10`)).toHaveCount(0);

      // Open Command Palette via Cmd/Ctrl+K
      await page.keyboard.press("ControlOrMeta+k");
      const combobox = page.getByRole("combobox", { name: "Quick search" });
      await expect(combobox).toBeVisible();
      await expect(combobox).toBeFocused();
      await expect(combobox).toHaveAttribute("aria-expanded", "true");
      const listboxId = await combobox.getAttribute("aria-controls");
      expect(listboxId).toBeTruthy();
      const listbox = page.locator(`#${listboxId}`);
      await expect(listbox).toHaveAttribute("role", "listbox");

      // Default palette still shows recent filler notes despite NotesPage searching "palette"
      await expect(listbox.getByRole("option", { name: new RegExp(`${tag} Filler Note 10`) })).toBeVisible();

      // Searching finds the oldest (10th) project and note beyond any 8-item truncation
      await combobox.fill(`${tag} First Classic`);
      await expect(listbox.getByRole("option", { name: new RegExp(`${tag} First Classic Project`) })).toBeVisible();
      await expect(listbox.getByRole("option", { name: new RegExp(`${tag} First Classic Note`) })).toBeVisible();

      // Keyboard navigation updates aria-activedescendant and Enter executes selection
      const firstActive = await combobox.getAttribute("aria-activedescendant");
      expect(firstActive).toBeTruthy();
      await page.keyboard.press("ArrowDown");
      const secondActive = await combobox.getAttribute("aria-activedescendant");
      expect(secondActive).toBeTruthy();
      expect(secondActive).not.toBe(firstActive);

      // Escape closes palette cleanly
      await page.keyboard.press("Escape");
      await expect(combobox).toBeHidden();

      // New Task command focuses quick-add from /notes
      await page.keyboard.press("ControlOrMeta+k");
      await expect(combobox).toBeVisible();
      await combobox.fill("Add a new task");
      await listbox.getByRole("option", { name: /Add a new task/i }).first().click();
      await expect(page).toHaveURL(/\/tasks/);
      await expect(page.getByLabel("New task title")).toBeFocused();
      // Transient ?new=1 should be consumed cleanly
      await expect(page).not.toHaveURL(/new=1/);

      // Switch to Completed tab (where quick-add is hidden) and invoke New Task again while already on /tasks
      await page.getByRole("tab", { name: /Completed/ }).click();
      await expect(page.getByLabel("New task title")).toHaveCount(0);
      await page.keyboard.press("ControlOrMeta+k");
      await combobox.fill("Add a new task");
      await listbox.getByRole("option", { name: /Add a new task/i }).first().click();
      await expect(page.getByLabel("New task title")).toBeVisible();
      await expect(page.getByLabel("New task title")).toBeFocused();
    } finally {
      for (const id of noteIds) {
        await page.request.delete(`/api/notes/${id}`, { headers: API_HEADERS }).catch(() => {});
      }
      for (const id of projectIds) {
        await page.request.delete(`/api/projects/${id}`, { headers: API_HEADERS }).catch(() => {});
      }
    }
  });

  test("notification center renders markdown independently without nested interactive elements @mobile", async ({ page }) => {
    await login(page);

    type MockNotif = { id: string; title: string; body: string; created_at: string; read_at: string | null; kind: string };
    let items: MockNotif[] = [
      {
        id: "notif-1",
        title: "Build report ready",
        body: "Read [the docs](https://example.com/docs)\n\n```ts\nconst answer = 42;\n```",
        created_at: new Date().toISOString(),
        read_at: null,
        kind: "reminder",
      },
      {
        id: "notif-2",
        title: "Daily digest",
        body: "Two tasks waiting for review.",
        created_at: new Date().toISOString(),
        read_at: null,
        kind: "digest",
      },
    ];

    await page.route("**/api/notifications**", async (route) => {
      const url = new URL(route.request().url());
      const method = route.request().method();
      if (url.pathname === "/api/notifications" && method === "GET") {
        const unread = items.filter((n) => !n.read_at).length;
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ notifications: items, unread }) });
      }
      if (url.pathname === "/api/notifications/read" && method === "POST") {
        const payload = route.request().postDataJSON() as { id?: string } | null;
        const now = new Date().toISOString();
        items = items.map((n) => (!payload?.id || n.id === payload.id ? { ...n, read_at: now } : n));
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
      }
      if (url.pathname.startsWith("/api/notifications/") && method === "DELETE") {
        const id = url.pathname.split("/").pop();
        items = items.filter((n) => n.id !== id);
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ deleted: true }) });
      }
      return route.continue();
    });

    await page.reload();
    await page.getByRole("button", { name: /Notifications/ }).click();
    const drawer = page.getByRole("dialog", { name: "Notifications" });
    await expect(drawer).toBeVisible();
    await expect(drawer.getByText("Build report ready")).toBeVisible();

    // Zero nested interactive HTML elements inside the Notification Center
    const nestedCount = await drawer.locator("button button, button a, a button, a a").count();
    expect(nestedCount).toBe(0);

    // Markdown link has safe external attributes and sits outside any button
    const docLink = drawer.getByRole("link", { name: "the docs" });
    await expect(docLink).toHaveAttribute("href", "https://example.com/docs");
    await expect(docLink).toHaveAttribute("rel", /noopener/);

    // Clicking the fenced code copy button does NOT mark the notification as read
    const copyBtn = drawer.getByRole("button", { name: "Copy" });
    await expect(copyBtn).toBeVisible();
    await copyBtn.click();
    expect(items[0]?.read_at).toBeNull();

    // Mark individual notification read via title button
    await drawer.getByRole("button", { name: "Build report ready" }).click();
    await expect.poll(() => items[0]?.read_at).not.toBeNull();
    expect(items[1]?.read_at).toBeNull();

    // Mark all read marks remaining unread notification
    await drawer.getByRole("button", { name: "Mark all as read" }).click();
    await expect.poll(() => items[1]?.read_at).not.toBeNull();

    // Delete notification removes it independently
    await drawer.getByRole("button", { name: "Delete notification" }).first().click();
    await expect(drawer.getByText("Build report ready")).toHaveCount(0);
    await expect(drawer.getByText("Daily digest")).toBeVisible();
  });

  test("theme switches persist across reloads and roll back on save failure", async ({ page }) => {
    await login(page);
    await page.goto("/settings");

    try {
      // Switch to Dark and verify persistence across reload
      const darkSave = page.waitForResponse((r) => r.url().endsWith("/api/settings") && r.request().method() === "PATCH");
      await page.getByRole("button", { name: "Dark", exact: true }).click();
      await expect(page.locator("html")).toHaveClass(/\bdark\b/);
      expect((await darkSave).ok()).toBeTruthy();
      await page.reload();
      await expect(page.locator("html")).toHaveClass(/\bdark\b/);

      // Switch to System and confirm persisted
      const sysSave = page.waitForResponse((r) => r.url().endsWith("/api/settings") && r.request().method() === "PATCH");
      await page.getByRole("button", { name: "System", exact: true }).click();
      expect((await sysSave).ok()).toBeTruthy();

      // Simulate server failure when switching to Light -> must roll back to System with error feedback
      await page.route("**/api/settings", (route) => {
        if (route.request().method() === "PATCH") {
          return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "save failed" }) });
        }
        return route.continue();
      });

      try {
        const failSave = page.waitForResponse((r) => r.url().endsWith("/api/settings") && r.request().method() === "PATCH");
        await page.getByRole("button", { name: "Light", exact: true }).click();
        expect((await failSave).status()).toBe(500);
        await expect(page.getByRole("alert").or(page.getByRole("status")).first()).toBeVisible();
        await expect.poll(() => page.evaluate(() => localStorage.getItem("talorys.theme"))).toBe("system");
      } finally {
        if (!page.isClosed()) await page.unrouteAll({ behavior: "wait" });
      }

      // Serialized persistence: clicking Dark then Light while Dark is delayed must never overlap writes
      // and must persist Light on the server across reload.
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((r) => {
        releaseFirst = r;
      });
      const seenThemes: string[] = [];
      const completedThemes: string[] = [];
      let activeWrites = 0;
      let maxActiveWrites = 0;
      await page.route("**/api/settings", async (route) => {
        if (route.request().method() !== "PATCH") return route.continue();
        const body = route.request().postDataJSON() as { theme?: string };
        if (!body?.theme) return route.continue();
        seenThemes.push(body.theme);
        const isFirst = seenThemes.length === 1;
        activeWrites++;
        maxActiveWrites = Math.max(maxActiveWrites, activeWrites);
        let response: Awaited<ReturnType<typeof route.fetch>>;
        try {
          if (isFirst) await firstGate;
          response = await route.fetch();
        } finally {
          activeWrites--;
        }
        await route.fulfill({ response });
        completedThemes.push(body.theme);
      });

      try {
        await page.getByRole("button", { name: "Dark", exact: true }).click();
        await expect.poll(() => seenThemes.length).toBe(1);
        await page.getByRole("button", { name: "Light", exact: true }).click();
        // While Dark is still pending, Light must remain queued (no overlapping PATCH)
        expect(seenThemes).toEqual(["dark"]);
        const lightSave = page.waitForResponse((r) => {
          if (!r.url().endsWith("/api/settings") || r.request().method() !== "PATCH") return false;
          const body = r.request().postDataJSON() as { theme?: string } | null;
          return body?.theme === "light";
        });
        releaseFirst();
        await expect.poll(() => completedThemes.length).toBe(2);
        expect((await lightSave).ok()).toBeTruthy();
        expect(seenThemes).toEqual(["dark", "light"]);
        expect(maxActiveWrites).toBe(1);
      } finally {
        releaseFirst();
        if (!page.isClosed()) await page.unrouteAll({ behavior: "wait" });
      }

      await page.reload();
      await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
      await expect(page.getByRole("button", { name: "Light", exact: true })).toHaveAttribute("aria-pressed", "true");
    } finally {
      await page.request.patch("/api/settings", { headers: API_HEADERS, data: { theme: "system" } }).catch(() => {});
    }
  });

  test("project-filtered note creation, project editing, deletion, and invalid filter recovery", async ({ page }) => {
    await login(page);
    const tag = `e2e-np-${Date.now()}`;
    let projectId = "";
    let noteId = "";

    const projRes = await page.request.post("/api/projects", {
      headers: API_HEADERS,
      data: { name: `Alpha ${tag}`, description: "Initial scope" },
    });
    expect(projRes.ok()).toBeTruthy();
    projectId = (await projRes.json()).project.id;

    try {
      // Filter Notes by the new project and create a note
      await page.goto(`/notes?project=${encodeURIComponent(projectId)}`);
      const noteCreateResp = page.waitForResponse((r) => r.url().endsWith("/api/notes") && r.request().method() === "POST");
      await page.getByRole("button", { name: "New note" }).first().click();
      const noteJson = await (await noteCreateResp).json();
      noteId = noteJson.note.id;
      expect(noteJson.note.project_id).toBe(projectId);

      // Update the title so it's easy to find in the filtered sidebar
      const titleInput = page.getByLabel("Note title");
      await titleInput.fill(`Scoped Note ${tag}`);
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.locator("aside").getByText(`Scoped Note ${tag}`)).toBeVisible();

      // Edit project name and description
      await page.goto(`/projects/${projectId}`);
      await expect(page.getByRole("heading", { name: `Alpha ${tag}` })).toBeVisible();
      await page.getByRole("button", { name: "Edit project" }).click();
      const editDialog = page.getByRole("dialog", { name: "Edit project" });
      await editDialog.getByLabel("Name").fill(`Renamed ${tag}`);
      await editDialog.getByLabel("Description").fill("Updated scope");
      await editDialog.getByRole("button", { name: "Save" }).click();
      await expect(page.getByRole("heading", { name: `Renamed ${tag}` })).toBeVisible();
      await expect(page.getByText("Updated scope")).toBeVisible();

      // Delete project with explicit confirmation
      await page.getByRole("button", { name: `Delete Renamed ${tag}` }).click();
      const deleteDialog = page.getByRole("dialog");
      await expect(deleteDialog).toBeVisible();
      await deleteDialog.getByRole("button", { name: "Delete" }).click();
      await expect(page).toHaveURL(/\/projects$/);
      const deletedId = projectId;
      projectId = "";

      // Navigating to /tasks or /notes with the deleted project ID recovers cleanly
      await page.goto(`/notes?project=${encodeURIComponent(deletedId)}`);
      await expect(page).not.toHaveURL(new RegExp(`project=${deletedId}`));
      await expect(page.getByText(`Scoped Note ${tag}`)).toBeVisible();

      await page.goto(`/tasks?project=${encodeURIComponent(deletedId)}`);
      await expect(page).not.toHaveURL(new RegExp(`project=${deletedId}`));
    } finally {
      if (noteId) await page.request.delete(`/api/notes/${noteId}`, { headers: API_HEADERS }).catch(() => {});
      if (projectId) await page.request.delete(`/api/projects/${projectId}`, { headers: API_HEADERS }).catch(() => {});
    }
  });

  test("today suggestion dismissal is scoped per suggestion and Undo restores exact statuses across navigation", async ({ page }) => {
    await login(page);

    // 1. Scoped suggestion dismissal
    let overdueCount = 2;
    await page.route("**/api/today", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          generated_at: new Date().toISOString(),
          timezone: "UTC",
          local_date: "2026-12-17",
          counts: { open: overdueCount, today: 0, overdue: overdueCount, upcoming: 0 },
          focus: [],
          tasks: { today: [], overdue: [], upcoming: [] },
          projects: [],
          automations: [],
          suggestion: { kind: "review_overdue", count: overdueCount },
        }),
      }),
    );

    await page.reload();
    await expect(page.getByText(/2 overdue tasks/)).toBeVisible();
    await page.getByRole("region", { name: "Suggested next step" }).getByRole("button", { name: "Dismiss" }).click();
    await expect(page.getByText(/2 overdue tasks/)).toHaveCount(0);

    // Same suggestion stays dismissed across reload
    await page.reload();
    await expect(page.getByText(/2 overdue tasks/)).toHaveCount(0);

    // A changed suggestion (count 3) becomes visible instead of staying globally suppressed
    overdueCount = 3;
    await page.reload();
    await expect(page.getByText(/3 overdue tasks/)).toBeVisible();
    await page.unroute("**/api/today");

    // 2. Undo restores exact 'in_progress' status even after navigating away
    const tag = `e2e-undo-${Date.now()}`;
    const res = await page.request.post("/api/tasks", {
      headers: API_HEADERS,
      data: { title: `${tag} In Progress Task`, status: "in_progress" },
    });
    expect(res.ok()).toBeTruthy();
    const taskId = (await res.json()).task.id;

    try {
      await page.reload();
      const focus = page.getByRole("region", { name: "Your Focus" });
      await expect(focus.getByText(`${tag} In Progress Task`)).toBeVisible();
      await focus.getByRole("button", { name: `Complete “${tag} In Progress Task”` }).click();
      await expect(page.getByRole("button", { name: "Undo", exact: true })).toBeVisible();

      // Navigate away to Notes, then click Undo on the toast
      await page.getByRole("navigation", { name: "Main" }).first().getByRole("link", { name: "Notes" }).click();
      await expect(page).toHaveURL(/\/notes/);
      const undoPost = page.waitForResponse((r) => r.url().endsWith(`/api/tasks/${taskId}/undo-complete`) && r.request().method() === "POST");
      await page.getByRole("button", { name: "Undo", exact: true }).click();
      const undoRes = await undoPost;
      expect(undoRes.ok()).toBeTruthy();
      expect((await undoRes.json()).task.status).toBe("in_progress");

      // 3. Stale Undo cannot reverse a newer completion on the same task
      await page.goto("/today");
      await expect(focus.getByText(`${tag} In Progress Task`)).toBeVisible();
      await focus.getByRole("button", { name: `Complete “${tag} In Progress Task”` }).click();
      await expect(page.getByRole("button", { name: "Undo", exact: true })).toBeVisible();

      // Reopen and recomplete via API so completion_version advances while the older toast is still visible
      expect((await page.request.patch(`/api/tasks/${taskId}`, { headers: API_HEADERS, data: { status: "todo" } })).ok()).toBeTruthy();
      expect((await page.request.patch(`/api/tasks/${taskId}`, { headers: API_HEADERS, data: { status: "done" } })).ok()).toBeTruthy();

      const staleUndoResp = page.waitForResponse((r) => r.url().endsWith(`/api/tasks/${taskId}/undo-complete`) && r.request().method() === "POST");
      await page.getByRole("button", { name: "Undo", exact: true }).click();
      expect((await staleUndoResp).status()).toBe(409);
      await expect(page.getByText("Task was already updated, so undo was skipped.")).toBeVisible();

      // Verify server kept the task `done`
      const checkRes = await page.request.get(`/api/tasks/${taskId}`, { headers: API_HEADERS });
      expect((await checkRes.json()).task.status).toBe("done");
    } finally {
      await page.request.delete(`/api/tasks/${taskId}`, { headers: API_HEADERS }).catch(() => {});
    }
  });

  test("mobile More drawer exposes all destinations, manages focus, and has no horizontal overflow @mobile", async ({ page, isMobile }) => {
    test.skip(!isMobile, "mobile only");
    await login(page);

    const moreBtn = page.getByRole("navigation", { name: "Main" }).last().getByRole("button", { name: "More" });
    await moreBtn.click();

    const drawer = page.getByRole("dialog", { name: "More" });
    await expect(drawer).toBeVisible();

    // Bottom sheet must span full viewport width and sit flush at the bottom on narrow and wide mobile viewports.
    const assertBottomSheetPosition = async () => {
      const vp = page.viewportSize()!;
      const box = await drawer.boundingBox();
      expect(box).not.toBeNull();
      expect(Math.abs(box!.x)).toBeLessThanOrEqual(1);
      expect(Math.abs(box!.width - vp.width)).toBeLessThanOrEqual(1);
      expect(Math.abs(box!.y + box!.height - vp.height)).toBeLessThanOrEqual(1);
    };
    await assertBottomSheetPosition();

    // Also verify wide mobile / small tablet (< 768px, e.g. 634x524) where max-w-lg previously left side gaps.
    const origViewport = page.viewportSize()!;
    await page.setViewportSize({ width: 634, height: 524 });
    await assertBottomSheetPosition();
    await page.setViewportSize(origViewport);

    for (const label of ["Projects", "Memory", "Automations", "Events", "Settings"]) {
      await expect(drawer.getByRole("link", { name: label })).toBeVisible();
    }
    await expect(drawer.getByRole("button", { name: "Lock" })).toBeVisible();

    // Escape closes drawer and restores focus to More button
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
    await expect(moreBtn).toBeFocused();

    // Navigate to Projects & Settings and assert zero horizontal overflow
    await moreBtn.click();
    await drawer.getByRole("link", { name: "Projects" }).click();
    await expect(page).toHaveURL(/\/projects/);
    const projectsOverflow = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(projectsOverflow).toBeLessThanOrEqual(page.viewportSize()!.width);

    await moreBtn.click();
    await drawer.getByRole("link", { name: "Settings" }).click();
    await expect(page).toHaveURL(/\/settings/);
    const settingsOverflow = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(settingsOverflow).toBeLessThanOrEqual(page.viewportSize()!.width);
  });

  test("all modals, drawers, command palette, and popovers stay inside mobile viewports @mobile", async ({ page, isMobile }) => {
    test.skip(!isMobile, "mobile only");
    await login(page);
    const origViewport = page.viewportSize()!;

    const expectWithinViewport = async (locator: ReturnType<Page["locator"]>, margin = 0) => {
      const vp = page.viewportSize()!;
      const box = await locator.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(margin - 1);
      expect(box!.y).toBeGreaterThanOrEqual(margin - 1);
      expect(box!.x + box!.width).toBeLessThanOrEqual(vp.width - margin + 1);
      expect(box!.y + box!.height).toBeLessThanOrEqual(vp.height - margin + 1);
      return box!;
    };

    try {
      // 1. NotificationCenter (right Drawer) stays flush right and full-height on narrow & wide mobile.
      for (const vp of [{ width: 360, height: 640 }, { width: 634, height: 524 }]) {
        await page.setViewportSize(vp);
        await page.getByRole("button", { name: /Notifications/i }).first().click();
        const notifDrawer = page.getByRole("dialog", { name: "Notifications" });
        await expect(notifDrawer).toBeVisible();
        const box = await expectWithinViewport(notifDrawer);
        expect(Math.abs(box.y)).toBeLessThanOrEqual(1);
        expect(Math.abs(box.height - vp.height)).toBeLessThanOrEqual(1);
        expect(Math.abs(box.x + box.width - vp.width)).toBeLessThanOrEqual(1);
        await page.keyboard.press("Escape");
        await expect(notifDrawer).toBeHidden();
      }

      // 2. CommandPalette stays within viewport on narrow mobile and short landscape, and shows mobile Close button.
      for (const vp of [{ width: 360, height: 640 }, { width: 667, height: 375 }]) {
        await page.setViewportSize(vp);
        await page.getByRole("button", { name: "Quick search" }).first().click();
        const palette = page.locator("dialog[data-command-palette]");
        await expect(palette).toBeVisible();
        await expectWithinViewport(palette, 8);
        if (vp.width < 640) {
          await palette.getByRole("button", { name: "Close" }).click();
        } else {
          await page.keyboard.press("Escape");
        }
        await expect(palette).toBeHidden();
      }

      // 3. ChatUsage popover & Chat Conversations left Drawer stay within narrow (360px) and wide (634px) mobile viewports.
      await page.goto("/chat");
      for (const vp of [{ width: 360, height: 640 }, { width: 634, height: 524 }]) {
        await page.setViewportSize(vp);
        await page.getByRole("button", { name: /AI usage/i }).click();
        const usagePopover = page.getByRole("dialog", { name: /Today/i });
        await expect(usagePopover).toBeVisible();
        await expectWithinViewport(usagePopover, 4);
        await page.keyboard.press("Escape");
        await expect(usagePopover).toBeHidden();

        await page.getByRole("button", { name: /Conversation history/i }).click();
        const leftDrawer = page.getByRole("dialog", { name: "Conversations" });
        await expect(leftDrawer).toBeVisible();
        const lBox = await expectWithinViewport(leftDrawer);
        expect(Math.abs(lBox.x)).toBeLessThanOrEqual(1);
        expect(Math.abs(lBox.y)).toBeLessThanOrEqual(1);
        expect(Math.abs(lBox.height - vp.height)).toBeLessThanOrEqual(1);
        await page.keyboard.press("Escape");
        await expect(leftDrawer).toBeHidden();
      }

      // 4. Centered Dialog modal fits cleanly within narrow portrait (360x640) and short landscape (667x375) without clipping footer.
      await page.goto("/automations");
      for (const vp of [{ width: 360, height: 640 }, { width: 667, height: 375 }]) {
        await page.setViewportSize(vp);
        await page.getByRole("button", { name: "New", exact: true }).click();
        const dialog = page.getByRole("dialog", { name: "New automation" });
        await expect(dialog).toBeVisible();
        await expectWithinViewport(dialog, 8);
        const createBtn = dialog.getByRole("button", { name: "Create" });
        await expect(createBtn).toBeVisible();
        await expectWithinViewport(createBtn, 4);
        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
      }
    } finally {
      await page.setViewportSize(origViewport);
    }
  });
});

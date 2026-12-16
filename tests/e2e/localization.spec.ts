import { expect, type Page, test } from "@playwright/test";

const PASSWORD = process.env.TALORYS_DEV_PASSWORD || "talorys-dev-password";

async function loginEnglish(page: Page) {
  await page.goto("/");
  await page.getByPlaceholder("Owner password").fill(PASSWORD);
  await page.getByRole("button", { name: "Unlock" }).click();
  await expect(page.getByRole("heading", { name: /Good (morning|afternoon|evening)/ })).toBeVisible();
}

async function resetLanguageToSystem(page: Page) {
  await page.request.post("/api/auth/login", {
    headers: { "x-talorys-request": "1" },
    data: { password: PASSWORD },
  });
  await page.request.patch("/api/settings", {
    headers: { "x-talorys-request": "1" },
    data: { language: "system" },
  });
}

test.describe.serial("Web UI localization", () => {
  test.afterEach(async ({ page }) => {
    await resetLanguageToSystem(page);
  });

  test("switches language to Polish, persists across reloads, covers core pages, and switches back to English", async ({ page }) => {
    await loginEnglish(page);

    // Select Polish from Settings -> General
    const sidebar = page.getByRole("complementary").first();
    await sidebar.getByRole("link", { name: "Settings" }).click();
    await expect(page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();
    await page.getByLabel("Language").selectOption("pl");

    await expect(page.locator("html")).toHaveAttribute("lang", "pl");
    await expect(page.getByRole("heading", { name: "Ustawienia", exact: true })).toBeVisible();

    // Navigation items appear in Polish
    const nav = page.getByRole("navigation").first();
    for (const label of ["Dziś", "Czat", "Zadania", "Notatki", "Pamięć", "Automatyzacje", "Zdarzenia"]) {
      await expect(nav.getByRole("link", { name: label })).toBeVisible();
    }
    await expect(sidebar.getByRole("link", { name: "Ustawienia" })).toBeVisible();

    // Reload and confirm Polish persists
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", "pl");
    await expect(page.getByRole("heading", { name: "Ustawienia", exact: true })).toBeVisible();

    // Integrations tab (Web search + MCP)
    await page.getByRole("tab", { name: "Integracje" }).click();
    await expect(page.getByRole("heading", { name: "Wyszukiwanie w sieci" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Serwery MCP" })).toBeVisible();

    // Today
    await nav.getByRole("link", { name: "Dziś" }).click();
    await expect(page.getByRole("heading", { name: /Dzień dobry|Dobry wieczór/ })).toBeVisible();
    await expect(page.getByRole("region", { name: "Przegląd dnia" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Twój priorytet" })).toBeVisible();

    // Chat
    await nav.getByRole("link", { name: "Czat" }).click();
    await expect(page.getByText("Co chcesz dziś zrobić?")).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Wiadomość", exact: true })).toBeVisible();

    // Tasks
    await nav.getByRole("link", { name: "Zadania" }).click();
    await expect(page.getByRole("heading", { name: "Zadania", exact: true })).toBeVisible();

    // Notes
    await nav.getByRole("link", { name: "Notatki" }).click();
    await expect(page.getByRole("heading", { name: "Notatki", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Nowa notatka" })).toBeVisible();

    // Memory
    await nav.getByRole("link", { name: "Pamięć" }).click();
    await expect(page.getByRole("heading", { name: "Pamięć", exact: true })).toBeVisible();

    // Automations
    await nav.getByRole("link", { name: "Automatyzacje" }).click();
    await expect(page.getByRole("heading", { name: "Automatyzacje", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Nowa" })).toBeVisible();

    // Events
    await nav.getByRole("link", { name: "Zdarzenia" }).click();
    await expect(page.getByRole("heading", { name: "Zdarzenia", exact: true })).toBeVisible();

    // Lock and verify Login page is localized in Polish
    await page.getByRole("button", { name: "Zablokuj" }).first().click();
    await expect(page.getByText("Twój osobisty agent AI. Twoja własna chmura.")).toBeVisible();
    await expect(page.getByPlaceholder("Hasło właściciela")).toBeVisible();
    await expect(page.getByRole("button", { name: "Odblokuj" })).toBeVisible();

    // Unlock again in Polish and switch back to English
    await page.getByPlaceholder("Hasło właściciela").fill(PASSWORD);
    await page.getByRole("button", { name: "Odblokuj" }).click();
    await expect(page.getByRole("heading", { name: "Zdarzenia", exact: true })).toBeVisible();

    await sidebar.getByRole("link", { name: "Ustawienia" }).click();
    await page.getByLabel("Język").selectOption("en");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await expect(page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();
  });

  test("detects browser-default language automatically when preference is system", async ({ browser, page }) => {
    await resetLanguageToSystem(page);
    const context = await browser.newContext({ locale: "pl-PL" });
    const plPage = await context.newPage();
    try {
      await plPage.goto("/");
      await expect(plPage.locator("html")).toHaveAttribute("lang", "pl");
      await expect(plPage.getByText("Twój osobisty agent AI. Twoja własna chmura.")).toBeVisible();
      await expect(plPage.getByRole("button", { name: "Odblokuj" })).toBeVisible();
    } finally {
      await context.close();
    }
  });

  test("preserves note titles matching translated defaults and avoids unnecessary autosaves on language switch", async ({ page }) => {
    await loginEnglish(page);
    const sidebar = page.getByRole("complementary").first();
    await sidebar.getByRole("link", { name: "Settings" }).click();
    await page.getByLabel("Language").selectOption("pl");
    await expect(page.locator("html")).toHaveAttribute("lang", "pl");

    // Create a new note in Polish: persisted title is "Untitled", sidebar presents "Bez tytułu", no immediate PATCH.
    await page.getByRole("navigation").first().getByRole("link", { name: "Notatki" }).click();
    let patchCount = 0;
    page.on("request", (r) => {
      if (r.method() === "PATCH" && r.url().includes("/api/notes/")) patchCount++;
    });

    await page.getByRole("button", { name: "Nowa notatka" }).click();
    await expect(page).toHaveURL(/\/notes\/[0-9a-f-]+/);
    const noteId = new URL(page.url()).pathname.split("/").pop()!;
    const titleInput = page.getByLabel("Tytuł notatki");
    const contentInput = page.getByLabel("Treść notatki");
    await expect(titleInput).toHaveValue("Untitled");
    await expect(titleInput).toHaveAttribute("placeholder", "Bez tytułu");

    await page.waitForTimeout(1500);
    expect(patchCount).toBe(0);

    // Intentionally save "Bez tytułu" as the user's real note title.
    await titleInput.fill("Bez tytułu");
    await contentInput.fill("Notatka użytkownika");
    await expect(page.getByText("Zapisano", { exact: true })).toBeVisible();

    const storedAfterSave = await (await page.request.get(`/api/notes/${noteId}`)).json();
    expect(storedAfterSave.note.title).toBe("Bez tytułu");
    expect(storedAfterSave.note.content).toBe("Notatka użytkownika");

    // Reopening the "Bez tytułu" note does not trigger autosave.
    patchCount = 0;
    await page.reload();
    await expect(page.getByLabel("Tytuł notatki")).toHaveValue("Bez tytułu");
    await page.waitForTimeout(1500);
    expect(patchCount).toBe(0);

    // Switching language to English leaves the stored title and content untouched and triggers no PATCH.
    await sidebar.getByRole("link", { name: "Ustawienia" }).click();
    await page.getByLabel("Język").selectOption("system");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");

    patchCount = 0;
    await page.goto(`/notes/${noteId}?edit=1`);
    await expect(page.getByLabel("Note title")).toHaveValue("Bez tytułu");
    await expect(page.getByLabel("Note content")).toHaveValue("Notatka użytkownika");
    await page.waitForTimeout(1500);
    expect(patchCount).toBe(0);

    // Live language switch while the editor is mounted does not modify a clean note or trigger PATCH.
    await page.evaluate(() => {
      Object.defineProperty(navigator, "languages", { value: ["pl-PL"], configurable: true });
      window.dispatchEvent(new Event("languagechange"));
    });
    await expect(page.locator("html")).toHaveAttribute("lang", "pl");
    await expect(page.getByLabel("Tytuł notatki")).toHaveValue("Bez tytułu");
    await page.waitForTimeout(1500);
    expect(patchCount).toBe(0);

    // Unsaved edits survive a live language switch without losing content or changing title.
    await page.getByLabel("Treść notatki").fill("Notatka użytkownika + szkic");
    await page.evaluate(() => {
      Object.defineProperty(navigator, "languages", { value: ["en-US"], configurable: true });
      window.dispatchEvent(new Event("languagechange"));
    });
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await expect(page.getByLabel("Note title")).toHaveValue("Bez tytułu");
    await expect(page.getByLabel("Note content")).toHaveValue("Notatka użytkownika + szkic");
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();

    const storedAfterEdit = await (await page.request.get(`/api/notes/${noteId}`)).json();
    expect(storedAfterEdit.note.title).toBe("Bez tytułu");
    expect(storedAfterEdit.note.content).toBe("Notatka użytkownika + szkic");

    // Clean up test note
    await page.getByRole("button", { name: "Delete note" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
  });

  test("localizes password-policy, structured API validation, and automation schedule errors in Polish", async ({ page }) => {
    await loginEnglish(page);
    await page.getByRole("complementary").first().getByRole("link", { name: "Settings" }).click();
    await page.getByLabel("Language").selectOption("pl");
    await expect(page.locator("html")).toHaveAttribute("lang", "pl");

    // 1. Password-policy error in Settings -> Security
    await page.getByRole("tab", { name: "Bezpieczeństwo" }).click();
    await page.locator("#pw-new").fill("short");
    await expect(page.getByText("Użyj co najmniej 10 znaków.")).toBeVisible();

    // 2. Structured backend API validation error in Settings -> AI
    await page.getByRole("tab", { name: "AI" }).click();
    const modelInput = page.getByLabel("ID modelu");
    await modelInput.fill("not-a-valid-model");
    await modelInput.locator("..").getByRole("button", { name: "Zapisz" }).click();
    await expect(page.getByText("Musi być identyfikatorem modelu Workers AI.")).toBeVisible();

    // 3. Client-side automation schedule validation in Polish
    await page.getByRole("navigation").first().getByRole("link", { name: "Automatyzacje" }).click();
    await page.getByRole("button", { name: "Nowa" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.locator("#auto-message").fill("Sprawdź plan");
    const createBtn = dialog.getByRole("button", { name: "Utwórz" });

    // Weekly with no days selected
    await dialog.locator("#auto-type").selectOption("weekly");
    const dayButtons = dialog.getByRole("group", { name: "Dni tygodnia" }).getByRole("button");
    const count = await dayButtons.count();
    for (let i = 0; i < count; i++) {
      const btn = dayButtons.nth(i);
      if ((await btn.getAttribute("aria-pressed")) === "true") {
        await btn.click();
      }
    }
    await expect(dialog.getByText("Wybierz co najmniej jeden dzień.")).toBeVisible();
    await expect(createBtn).toBeDisabled();

    // Interval below minimum
    await dialog.locator("#auto-type").selectOption("interval");
    await dialog.locator("#auto-min").fill("5");
    await expect(dialog.getByText("Odstęp musi wynosić co najmniej 15 minut.")).toBeVisible();
    await expect(createBtn).toBeDisabled();

    // Monthly day out of range
    await dialog.locator("#auto-type").selectOption("monthly");
    await dialog.locator("#auto-day").fill("32");
    await expect(dialog.getByText("Dzień miesiąca musi mieścić się w zakresie od 1 do 31.")).toBeVisible();
    await expect(createBtn).toBeDisabled();

    // Valid daily schedule keeps underlying time value intact
    await dialog.locator("#auto-type").selectOption("daily");
    await dialog.locator("#auto-time").fill("08:30");
    await expect(createBtn).toBeEnabled();
    await expect(dialog.locator("#auto-time")).toHaveValue("08:30");
  });
});

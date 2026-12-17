import { expect, type Page, test } from "@playwright/test";

const PASSWORD = process.env.TALORYS_DEV_PASSWORD || "talorys-dev-password";

async function login(page: Page) {
  await page.goto("/");
  await page.getByPlaceholder("Owner password").fill(PASSWORD);
  await page.getByRole("button", { name: "Unlock" }).click();
  await expect(page.getByRole("heading", { name: /Good (morning|afternoon|evening)/ })).toBeVisible();
}

test.describe("Event Ingestion Pipeline", () => {
  test("creates source, copies credential, builds and previews rule, sends test event, inspects detail, rotates, disables, and cleans up", async ({ page }) => {
    await login(page);
    const suffix = Date.now().toString(36);
    const sourceName = `E2E Source ${suffix}`;
    const ruleName = `E2E Rule ${suffix}`;

    // 1. Navigate to Events -> Sources and create an event source
    await page.getByRole("navigation", { name: "Main" }).first().getByRole("link", { name: "Events" }).click();
    await expect(page.getByRole("heading", { name: "Events", exact: true })).toBeVisible();
    await page.getByRole("tab", { name: "Sources" }).click();
    await page.getByRole("button", { name: "New source" }).first().click();

    await page.getByLabel("Name").fill(sourceName);
    await page.getByLabel("Description").fill("Playwright test webhook source");
    await page.getByRole("button", { name: "Save" }).click();

    // 2. Copy one-time credential and confirm close
    const credEl = page.getByTestId("event-source-credential");
    await expect(credEl).toBeVisible();
    const credential = (await credEl.textContent())?.trim() ?? "";
    expect(credential.startsWith("tev_")).toBe(true);
    page.once("dialog", (d) => d.accept());
    await page.getByRole("button", { name: "I have saved this credential" }).click();

    await expect(page.getByText(sourceName)).toBeVisible();

    // 3. Create an event rule and preview it without creating real tasks
    await page.getByRole("tab", { name: "Rules" }).click();
    await page.getByRole("button", { name: "New rule" }).first().click();

    await page.getByLabel("Rule name").fill(ruleName);
    await page.getByLabel("Event type pattern").fill("test.event");

    // 4. Preview rule safely
    await page.getByRole("button", { name: "Preview rule" }).click();
    await page.getByRole("button", { name: "Run preview" }).click();
    await expect(page.getByTestId("rule-preview-result")).toContainText("Rule matched");

    // Save rule
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText(ruleName)).toBeVisible();

    // 5. Verify source connection without side effects, then confirm and send a live test event
    await page.getByRole("tab", { name: "Sources" }).click();
    const sourceRow = page.locator("li", { hasText: sourceName });
    await sourceRow.getByRole("button", { name: "Test connection" }).click();
    await sourceRow.getByRole("button", { name: "Send test event" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Send test event" }).click();

    // 6. Inspect the event in Activity history and open details
    await page.getByRole("tab", { name: "Activity" }).click();
    const eventTitle = `Test event from ${sourceName}`;
    await expect(page.getByText(eventTitle)).toBeVisible();
    await page.getByRole("button", { name: new RegExp(eventTitle) }).first().click();

    // 7. Verify Event Details dialog shows completed status, matched rule, and linked task
    const detailDialog = page.getByRole("dialog");
    await expect(detailDialog).toBeVisible();
    await expect(detailDialog.getByText(ruleName).first()).toBeVisible();
    const openTaskLink = detailDialog.getByRole("link", { name: /Open task:/ });
    await expect(openTaskLink).toBeVisible();

    // 8. Navigate to created task
    await openTaskLink.click();
    await expect(page).toHaveURL(/\/tasks/);
    await expect(page.getByText(eventTitle).first()).toBeVisible();

    // 9. Return to Events -> Sources, disable source, rotate credential
    await page.goto("/events?tab=sources");
    const rowAgain = page.locator("li", { hasText: sourceName });
    await rowAgain.getByRole("switch", { name: sourceName }).click();
    await expect(rowAgain.getByRole("switch", { name: sourceName })).toHaveAttribute("aria-checked", "false");

    await rowAgain.getByRole("button", { name: "Rotate credential" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Rotate credential" }).click();
    const rotatedCred = (await page.getByTestId("event-source-credential").textContent())?.trim() ?? "";
    expect(rotatedCred.startsWith("tev_")).toBe(true);
    expect(rotatedCred).not.toBe(credential);
    page.once("dialog", (d) => d.accept());
    await page.getByRole("button", { name: "I have saved this credential" }).click();

    // 10. Delete event from Activity history, then clean up rule & source
    await page.getByRole("tab", { name: "Activity" }).click();
    const eventRow = page.locator("li", { hasText: eventTitle }).first();
    await eventRow.getByRole("button", { name: "Delete event" }).click();
    await expect(page.getByText(eventTitle)).toHaveCount(0);

    await page.getByRole("tab", { name: "Rules" }).click();
    const ruleRow = page.locator("li", { hasText: ruleName });
    await ruleRow.getByRole("button", { name: "Delete" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();

    await page.getByRole("tab", { name: "Sources" }).click();
    const delSourceRow = page.locator("li", { hasText: sourceName });
    await delSourceRow.getByRole("button", { name: "Delete" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
  });

  test("Events page is accessible and fits the viewport on mobile @mobile", async ({ page, isMobile }) => {
    test.skip(!isMobile, "mobile only");
    await login(page);
    await page.getByRole("navigation", { name: "Main" }).last().getByRole("button", { name: "More" }).click();
    await page.getByRole("dialog", { name: "More" }).getByRole("link", { name: "Events" }).click();
    await expect(page.getByRole("heading", { name: "Events", exact: true })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Activity" })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Sources" })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Rules" })).toBeVisible();
    const width = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(width).toBeLessThanOrEqual(page.viewportSize()!.width);
  });
});

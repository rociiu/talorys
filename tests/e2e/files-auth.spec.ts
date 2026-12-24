import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";

const auth = "https://auth.example.org";
const managed = "https://talorys-alpha123-web.pages.dev";
const state = "11111111-1111-4111-8111-111111111111";
const challenge = "a".repeat(43);
const start = auth + "/#state=" + state + "&client=published&challenge=" + challenge;
const headers = Object.fromEntries(readFileSync("apps/files-auth/_headers", "utf8").trim().split("\n").slice(1).map((line) => {
  const colon = line.indexOf(":");
  return [line.slice(0, colon).trim(), line.slice(colon + 1).trim()];
}));

async function serveRelay(page: Page, trustedOrigins: string[] = []) {
  await page.route(auth + "/**", (r) => {
    const path = new URL(r.request().url()).pathname;
    if (path === "/config.json") return r.fulfill({ headers, json: { origin: auth, clientId: "published", trustedOrigins } });
    if (!["/", "/style.css", "/relay.js"].includes(path)) return r.abort();
    return r.fulfill({ headers, path: "apps/files-auth" + (path === "/" ? "/index.html" : path) });
  });
}

async function launch(page: Page, site: string) {
  await page.route(site + "/**", (r) => r.fulfill({
    headers: { "Referrer-Policy": "same-origin" }, contentType: "text/html",
    body: `<a href="${start}&return_to=https://foreign.example" referrerpolicy="origin">Start</a>`,
  }));
  await page.goto(site + "/settings?tab=Integrations");
  await page.getByText("Start").click();
}

test("shared authorization starts with one click and keeps private setup available @mobile", async ({ page }) => {
  await page.goto("/");
  await page.getByPlaceholder("Owner password").fill(process.env.TALORYS_DEV_PASSWORD || "talorys-dev-password");
  await page.getByRole("button", { name: "Unlock" }).click();
  await expect(page.getByRole("heading", { name: /Good (morning|afternoon|evening)/ })).toBeVisible();
  const site = new URL(page.url()).origin;
  await page.route("**/api/files/setup", (r) => r.fulfill({ json: { target: {
    account: "a".repeat(32), shared: { origin: auth }, worker: "talorys-alpha123-agent",
    bucket: "talorys-alpha123-files", redirect: site + "/settings/cloudflare",
  } } }));
  await page.route("**/api/files/setup/start", (r) => {
    expect(r.request().postDataJSON()).toEqual({ shared: true, accept_billing: true });
    return r.fulfill({ json: { url: start } });
  });
  await page.route(auth + "/**", (r) => {
    expect(r.request().headers().referer).toBe(site + "/");
    return r.fulfill({ body: "Start relay" });
  });
  await page.goto("/settings?tab=Integrations");
  const manual = page.getByText("Other setup options", { exact: true });
  await expect(manual).toBeVisible();
  const client = page.getByLabel("OAuth client ID", { exact: true });
  await expect(client).not.toBeVisible();
  await manual.click();
  await expect(client).toBeVisible();
  await manual.click();
  await page.getByRole("button", { name: "Authorize with Cloudflare" }).click();
  await expect(page).toHaveURL(start);
});

for (const trusted of [true, false]) {
  test(`relay binds the return to the initiating tab and consumes state once (trusted=${trusted}) @mobile`, async ({ page }) => {
    const site = trusted ? "https://team.example.org" : managed;
    await serveRelay(page, trusted ? [site] : []);
    let callback = "";
    await page.route("https://dash.cloudflare.com/**", (r) => {
      const params = new URL(r.request().url()).searchParams;
      expect(params.get("state")).not.toBe(state);
      expect(params.get("redirect_uri")).toBe(auth + "/");
      expect(params.get("code_challenge")).toBe(challenge);
      expect(params.get("response_mode")).toBe("fragment");
      expect(params.get("scope")).toBe("workers-scripts.write workers-r2.write");
      callback = auth + "/#code=single-use&state=" + params.get("state");
      return r.fulfill({ contentType: "text/html", body: `<script>location.replace("${callback}")</script>` });
    });
    await launch(page, site);
    if (!trusted) {
      await expect(page.getByText(site, { exact: true })).toBeVisible();
      await page.getByRole("button", { name: /I own this site/ }).click();
    }
    await expect(page).toHaveURL(site + "/settings/cloudflare#state=" + state + "&code=single-use");
    await page.goto(callback);
    await expect(page.getByRole("status")).toContainText("Could not verify");
    await expect(page).toHaveURL(auth + "/");
  });
}

test("relay rejects lookalikes and unsolicited callbacks, and cancellation returns no code", async ({ page }) => {
  await serveRelay(page);
  await launch(page, managed + ".evil.example");
  await expect(page.getByRole("status")).toContainText("Could not verify");
  await page.goto(managed + ".evil.example");
  await page.goto(auth + "/#code=bad&state=" + state);
  await expect(page.getByRole("status")).toContainText("Could not verify");
  await launch(page, managed);
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page).toHaveURL(managed + "/settings/cloudflare#state=" + state);
});

test("relay rejects invalid stored destinations and confines callback data to the fragment", async ({ page }) => {
  await serveRelay(page);
  await page.goto(auth);
  await expect(page.getByRole("status")).toContainText("Could not verify");
  const callback = async (site: string) => {
    await page.evaluate(({ site, state }) => {
      sessionStorage.setItem("talorys.files.handoff", JSON.stringify({ site, nonce: state, state, expires: Date.now() + 60000 }));
    }, { site, state });
    await page.goto(auth + "/?callback#state=" + state + "&code=a%23b%26state%3Dother");
  };
  for (const invalid of ["http://team.example.org", managed + ".example.org", managed + "/other", "javascript:void(0)", "https://team.example.org"]) {
    await callback(invalid);
    await expect(page.getByRole("status")).toContainText("Could not verify");
    await expect(page).toHaveURL(auth + "/");
  }
  await page.route(managed + "/**", (r) => r.fulfill({ body: "Returned" }));
  await callback(managed);
  await expect(page).toHaveURL(managed + "/settings/cloudflare#state=" + state + "&code=a%23b%26state%3Dother");
});

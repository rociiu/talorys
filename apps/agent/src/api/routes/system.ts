import { BACKUP_MAX_BYTES, type HealthReport, TALORYS_VERSION, type UsageReport, WEB_SEARCH_KEY_SECRETS, WEB_SEARCH_PROVIDER_NAMES, settingsUpdateSchema } from "@talorys/shared";
import { ValidationError } from "../errors";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../app";
import { body } from "../middleware";
import { schemaVersion } from "../../db/migrations";
import { exportStream } from "../../services/backup-export";
import { importData } from "../../services/backup";
import { WORKERS_AI_PRICING } from "../../ai/pricing";
import { checkForUpdate } from "../../services/update-check";

export const systemRoutes = new Hono<AppEnv>();

/**
 * Non-inference health check used by the installer and monitoring.
 * Verifies storage and configuration without calling Workers AI. The route is public, so the
 * exact version and schema (which tell an attacker what a deployment is missing) need a login.
 */
systemRoutes.get("/health", (c) => {
  const s = c.env.agent.services;
  let storage: HealthReport["storage"] = "ok";
  let version = 0;
  try {
    version = schemaVersion(s.db);
    s.db.one(`SELECT count(*) AS n FROM tal_settings`);
  } catch {
    storage = "error";
  }
  const configured = {
    password: s.auth.passwordConfigured(),
    session_secret: (c.env.env.SESSION_SECRET?.length ?? 0) >= 32,
  };
  const signedIn = !!c.get("sessionId") || !!c.get("remote");
  const report: HealthReport = {
    ok: storage === "ok" && s.auth.isConfigured(),
    ...(signedIn ? { version: TALORYS_VERSION, schema_version: version } : {}),
    storage,
    configured,
    ai_binding: !!c.env.env.AI,
    push: s.push.configured(),
    time: new Date().toISOString(),
  };
  return c.json(report, report.ok ? 200 : 503);
});

systemRoutes.get("/settings", (c) => c.json({ settings: c.env.agent.services.settings.get() }));

systemRoutes.patch("/settings", async (c) => {
  const patch = await body(c, settingsUpdateSchema);
  const s = c.env.agent.services;
  const before = s.settings.get();
  const provider = patch.webSearch?.provider;
  if (provider && provider !== "off" && provider !== before.webSearch.provider && !s.webSearch.configured(provider)) {
    throw new ValidationError(`${WEB_SEARCH_PROVIDER_NAMES[provider]} needs an API key first. Set the ${WEB_SEARCH_KEY_SECRETS[provider]} Worker secret.`);
  }
  const settings = s.settings.update(patch);
  if (settings.timezone !== before.timezone) await s.automations.rearmAll();
  if (settings.demoMode !== before.demoMode) {
    s.activity.record("settings.demo_mode", settings.demoMode ? "Demo mode enabled (mock AI)" : "Demo mode disabled");
  }
  const ws = settings.webSearch;
  if (ws.provider !== before.webSearch.provider || ws.policy !== before.webSearch.policy) {
    s.activity.record(
      "settings.web_search",
      ws.provider === "off" ? "Web search turned off" : `Web search on: ${WEB_SEARCH_PROVIDER_NAMES[ws.provider]}, ${ws.policy === "approve" ? "asks before each search" : "searches without asking"}`,
    );
  }
  return c.json({ settings });
});

/** Which web search providers have a key. The keys themselves never leave the backend. */
systemRoutes.get("/web-search", (c) => c.json(c.env.agent.services.webSearch.status()));

systemRoutes.get("/usage", (c) => {
  const s = c.env.agent.services;
  const settings = s.settings.get();
  const report: UsageReport = {
    day: new Date().toISOString().slice(0, 10),
    today: s.usage.today(),
    last_7_days: s.usage.lastDays(7),
    limits: settings.limits,
    model: settings.model,
    note:
      "Local estimates for this app before Cloudflare's free allocation, not a bill. Tokens marked est. are ~4 characters per token. Embeddings have their own daily cap.",
    dashboard_url: "https://dash.cloudflare.com/?to=/:account/ai/workers-ai",
    pricing: WORKERS_AI_PRICING,
  };
  return c.json(report);
});

systemRoutes.get("/system", (c) => {
  const s = c.env.agent.services;
  return c.json({
    version: TALORYS_VERSION,
    deployed_version: c.env.env.TALORYS_DEPLOYED_VERSION ?? null,
    installation_id: c.env.env.TALORYS_INSTALLATION_ID ?? null,
    schema_version: schemaVersion(s.db),
    ai_binding: !!c.env.env.AI,
    ai_provider: c.env.agent.aiProvider()?.id ?? "none",
    environment: c.env.env.TALORYS_ENV === "development" ? "development" : "production",
  });
});

systemRoutes.get("/system/update", async (c) => {
  const current = c.env.env.TALORYS_DEPLOYED_VERSION ?? TALORYS_VERSION;
  return c.json(await checkForUpdate(c.env.agent.services.settings, current));
});

systemRoutes.get("/activity", (c) => c.json({ activity: c.env.agent.services.activity.list(100) }));

systemRoutes.get("/export", (c) => {
  const parts = c.req.query("parts") === "1";
  c.env.agent.services.activity.record("data.exported", "Started a backup export");
  return new Response(exportStream(c.env.agent.services, parts), {
    headers: {
      "content-type": parts ? "application/x-ndjson" : "application/json; charset=utf-8",
      ...(!parts && { "content-disposition": `attachment; filename="talorys-backup.json"` }),
    },
  });
});

systemRoutes.post("/import", async (c) => {
  const raw = await body(c, z.unknown(), BACKUP_MAX_BYTES);
  const summary = await importData(c.env.agent.services, raw);
  return c.json({ imported: summary });
});

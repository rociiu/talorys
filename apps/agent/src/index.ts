import { getAgentByName } from "agents";
import { AGENT_INSTANCE_NAME, checkPasswordStrength, isPasswordHash } from "@talorys/shared";
import type { Env } from "./env";

export { TalorysAgent } from "./agent/talorys-agent";

/**
 * Backend entry point. The installer deploys it with workers_dev and preview
 * URLs disabled, so it is reachable only through the Pages Function service
 * binding. A one-Worker deploy (wrangler.standalone.jsonc) serves the UI as
 * static assets and routes /api here; it is then public, behind the same auth.
 *
 * Every /api request is forwarded to the single owner agent ("personal-agent").
 * The instance name is fixed server-side; clients cannot choose agent identities.
 */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    // A "sub" path segment is the Agents SDK's sub-agent routing marker; Talorys has no sub-agents.
    const isSubAgentPath = url.pathname.split("/").includes("sub");
    if ((!url.pathname.startsWith("/api/") && url.pathname !== "/api") || isSubAgentPath) {
      return Response.json({ error: { code: "NOT_FOUND", message: "Not found" } }, { status: 404 });
    }
    // WebSocket upgrades are not part of the API surface.
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      return Response.json({ error: { code: "FORBIDDEN", message: "WebSockets are not supported" } }, { status: 400 });
    }
    // The installer uploads code before provisioning credentials. Do not even
    // initialize the owner Durable Object during that interval.
    if ((env.SESSION_SECRET?.length ?? 0) < 32 ||
      (!isPasswordHash(env.OWNER_PASSWORD_HASH) && (!env.OWNER_PASSWORD || checkPasswordStrength(env.OWNER_PASSWORD) !== null))) {
      return Response.json(
        { error: { code: "NOT_CONFIGURED", message: "Owner credentials are not configured." } },
        { status: 503, headers: { "Cache-Control": "no-store" } },
      );
    }
    const agent = await getAgentByName(env.TalorysAgent, AGENT_INSTANCE_NAME);
    return agent.fetch(request);
  },
} satisfies ExportedHandler<Env>;

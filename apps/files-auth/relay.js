// This origin receives no tokens or PKCE verifiers. Keep both hops in the same tab.
// The provider's state is independent of any value supplied by an installation.
const key = "talorys.files.handoff";
const statusText = document.querySelector("#status");
const params = new URLSearchParams(location.hash.slice(1));
history.replaceState(null, "", "/");

async function connect() {
  const { clientId, origin, trustedOrigins } = await (await fetch("/config.json", {
    credentials: "omit", cache: "no-store", redirect: "error",
  })).json();
  if (!clientId || !Array.isArray(trustedOrigins) || location.origin !== origin || location.protocol !== "https:") throw new Error();
  const trusted = (site) => trustedOrigins.includes(site);
  const allowed = (site) => /^https:\/\/talorys-[a-z][a-z0-9]{3,15}-web\.pages\.dev$/.test(site) ||
    (trusted(site) && new URL(site).origin === site && site.startsWith("https://"));
  const state = params.get("state");
  if (!state || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(state)) throw new Error();

  if (params.has("challenge")) {
    sessionStorage.removeItem(key);
    // No caller-supplied return URL. The browser identifies the initiating site.
    const site = new URL(document.referrer).origin;
    const challenge = params.get("challenge");
    if (!allowed(site) || !/^[a-zA-Z0-9_-]{43}$/.test(challenge) ||
      params.get("client") !== clientId || params.has("code") || params.has("error")) throw new Error();
    const proceed = () => {
      const nonce = crypto.randomUUID();
      sessionStorage.setItem(key, JSON.stringify({ nonce, state, site, expires: Date.now() + 600000 }));
      const query = new URLSearchParams({
        client_id: clientId, redirect_uri: origin + "/", response_type: "code", response_mode: "fragment",
        scope: "workers-scripts.write workers-r2.write", state: nonce,
        code_challenge_method: "S256", code_challenge: challenge,
      });
      location.replace("https://dash.cloudflare.com/oauth2/auth?" + query);
    };
    if (trusted(site)) return proceed();
    statusText.textContent = "Check that this is your Talorys address before authorizing Cloudflare access.";
    document.querySelector("#site").textContent = site;
    document.querySelector("section").hidden = false;
    document.querySelector("button").onclick = () => {
      try { proceed(); } catch { failed(); }
    };
    document.querySelector("#cancel").onclick = () => location.replace(site + "/settings/cloudflare#state=" + state);
    return;
  }

  const pending = JSON.parse(sessionStorage.getItem(key));
  if (!pending || pending.nonce !== state || pending.expires <= Date.now() || !allowed(pending.site)) throw new Error();
  sessionStorage.removeItem(key);
  const result = new URLSearchParams({ state: pending.state });
  const code = params.get("code");
  if (code && !params.has("error")) result.set("code", code);
  location.replace(pending.site + "/settings/cloudflare#" + result);
}

function failed() {
  document.querySelector("section").hidden = true;
  statusText.textContent = "Could not verify this request. Return to Talorys Settings and retry in the same tab or use manual setup.";
}

connect().catch(failed);

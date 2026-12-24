# Publish the shared Cloudflare authorization flow

This is a one-time setup for release maintainers. Installation owners can then choose **Authorize with Cloudflare** in **Settings → Integrations → Files & Storage**. They need an active R2 subscription and permission to edit Workers and R2. They do not register an application or handle credentials.

The repository ships with an empty [release configuration](../apps/files-auth/config.json). Until a maintainer completes these steps and ships an updated installer, Settings keeps the [private client and CLI options](files.md#connect-storage-from-settings). The shared flow is optional. Existing Files connections work independently of the relay.

## 1. Reserve a dedicated HTTPS origin

Use a domain you control, for example `https://auth.example.org`. Create a dedicated [Cloudflare Pages project](https://developers.cloudflare.com/pages/get-started/direct-upload/) and [attach the custom domain](https://developers.cloudflare.com/pages/configuration/custom-domains/). Deploy only the contents of `apps/files-auth/` at the root. Use no build command. Include [`_headers`](https://developers.cloudflare.com/pages/configuration/headers/).

Keep exclusive control of this origin. Disable injected analytics, script optimizers, third-party scripts, access challenges that redirect the callback, and request logging of referrers. Do not host user content, redirects, service workers or unrelated apps here. The browser running this page handles a short-lived authorization code. Protect publishing access like the installer release pipeline.

## 2. Register one Cloudflare application

Follow [Cloudflare's OAuth client guide](https://developers.cloudflare.com/fundamentals/oauth/create-an-oauth-client/). In **Manage Account → OAuth clients**, choose **Create client** and start with private visibility for testing.

| Field | Value |
| --- | --- |
| Name, logo and client URL | Talorys Files, your logo and a website you control |
| Redirect URL | Exact origin with trailing slash, e.g. `https://auth.example.org/` |
| Response and grant | Code and Authorization Code |
| Token endpoint authentication | None, with S256 PKCE |
| Required scopes | Workers Scripts Write (`workers-scripts.write`) and Workers R2 Storage Write (`workers-r2.write`) |

Do not enable refresh tokens or add installation URLs. Never put a secret, API token or account credentials in the release.

## 3. Configure and test before publishing

Edit [apps/files-auth/config.json](../apps/files-auth/config.json) once for both the static site and the bundled agent. For example, replace the following placeholders with your actual origin and public client ID.

```json
{
  "origin": "https://auth.example.org",
  "clientId": "your-public-client-id",
  "trustedOrigins": []
}
```

Use an HTTPS origin without a path or trailing slash in the JSON. Keep `trustedOrigins` empty for general distribution. An installer-created site at `https://talorys-<installation-id>-web.pages.dev` gets an explicit address check on the relay. Anyone can register a similarly named site. Owners should cancel if the address is unfamiliar.

For installations you operate and have verified, you can list exact HTTPS origins in `trustedOrigins` to go directly to Cloudflare consent. This also enables custom domains. Entries are public and bypass the address check. Never list previews, third-party tenants or wildcard domains. Remove entries **before** releasing control of a domain. Other domains, older installations missing the hosting account ID and browsers blocking referrers or session storage can use manual setup.

1. Deploy the configured directory to the dedicated Pages production branch. Verify the root returns the page directly, `/config.json` matches the release, and the root response has the CSP, frame restrictions, no-referrer and no-store headers. No other origin should serve as the registered callback.
2. Run `npm ci`, `npm run build`, `npm test`, `npm run test:e2e -- files-auth.spec.ts files.spec.ts` and `npm run test:pack` from the repository root. The browser tests simulate the provider.
3. Use the built installer in a disposable account where the private client can be authorized. Verify cancellation first. With billing approved, authorize on a test installation, verify the actual private bucket and Worker binding, open Files and check that an update preserves the bucket. This live test can incur R2 charges.
4. Verify ownership of the client URL domain with the DNS TXT record Cloudflare provides. Review the logo, scopes and URLs. **Making the client public is permanent.** Promote it only when ready, then test with a second account and publish the installer built with the same configuration. Existing installations must update to get the button.

## Data flow and recovery

The owner initiates setup in the signed-in tab. The installation keeps the verifier and session-bound state for up to ten minutes. The browser shares the initiating origin via its referrer and sends the challenge, public ID and state in the fragment. The relay checks the origin, keeps the return site and an independent nonce in tab session storage, then sends the browser to Cloudflare. The relay consumes that nonce once and returns only to the initiating site's fixed `/settings/cloudflare` path. It never accepts a return URL parameter.

The browser clears the fragments. The agent checks the original session, origin, state and client, exchanges the code with [Cloudflare](https://developers.cloudflare.com/fundamentals/oauth/integrate-with-cloudflare/), attaches storage and attempts token revocation. The relay server receives normal web request metadata including the site origin, but no workspace data, code fragment, PKCE verifier or access token.

If the relay is unavailable, go back to Settings and open **Other setup options**. To withdraw shared setup, disable authorization at the provider and remove the relay page, retain control of the domain, then ship a build with empty configuration. Old installations retain their compiled settings until updated.

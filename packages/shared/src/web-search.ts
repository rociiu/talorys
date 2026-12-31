import { z } from "zod";

/**
 * Search APIs the built-in web_search tool can use. Most need their own key, set as a Worker secret;
 * the providers in `WEB_SEARCH_KEYLESS` also work without one.
 */
export const WEB_SEARCH_PROVIDERS = ["tavily", "exa", "youcom", "keenable"] as const;
export type WebSearchProvider = (typeof WEB_SEARCH_PROVIDERS)[number];

/** The Worker secret that holds each provider's API key. */
export const WEB_SEARCH_KEY_SECRETS = {
  tavily: "TAVILY_API_KEY",
  exa: "EXA_API_KEY",
  youcom: "YDC_API_KEY",
  keenable: "KEENABLE_API_KEY",
} as const satisfies Record<WebSearchProvider, string>;

/** Providers that can be picked without a key. Setting their secret is optional and raises the limits. */
export const WEB_SEARCH_KEYLESS: readonly WebSearchProvider[] = ["youcom", "keenable"];

export const WEB_SEARCH_PROVIDER_NAMES: Record<WebSearchProvider, string> = {
  tavily: "Tavily",
  exa: "Exa",
  youcom: "You.com",
  keenable: "Keenable",
};

/** The name of the built-in web search tool. */
export const WEB_SEARCH_TOOL = "web_search";

/**
 * `approve` shows each query on an approval card and searches only after the owner approves it;
 * `auto` searches at once and is the owner's decision to let queries leave without review.
 */
export const WEB_SEARCH_POLICIES = ["approve", "auto"] as const;
export type WebSearchPolicy = (typeof WEB_SEARCH_POLICIES)[number];

export const webSearchSettingsSchema = z.object({
  /** "off" (the default) offers no tool and sends nothing. */
  provider: z.enum(["off", ...WEB_SEARCH_PROVIDERS]),
  policy: z.enum(WEB_SEARCH_POLICIES),
});
export type WebSearchSettings = z.infer<typeof webSearchSettingsSchema>;

export const DEFAULT_WEB_SEARCH: WebSearchSettings = { provider: "off", policy: "approve" };

/** Which providers this deployment has a key for. Keys themselves never leave the backend. */
export interface WebSearchStatus {
  /** `keyless` is true while a provider that works without a key is running without one. */
  providers: { id: WebSearchProvider; name: string; configured: boolean; secret: string; keyless: boolean }[];
}

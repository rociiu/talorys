# Web search

Talorys can look things up on the public web in chat ("is the museum open on
Monday?", "what's new in Node 24?") through a built-in `web_search` tool. It is
**off by default**. While it is off, there is no tool, the prompt still says
Talorys can't browse the web, and nothing is sent anywhere.

## Providers

| Provider | Secret | Free allowance (check the provider's pricing) |
|---|---|---|
| [Tavily](https://tavily.com) | `TAVILY_API_KEY` | 1,000 credits a month, no card |
| [Exa](https://exa.ai) | `EXA_API_KEY` | Monthly free credits |
| [You.com](https://you.com) | `YDC_API_KEY` (optional) | Works without a key; a key raises the limits |
| [Keenable](https://keenable.ai) | `KEENABLE_API_KEY` (optional) | Works without a key, with an hourly limit per IP address that may change; a key raises the limits |

All four are third-party services with their own terms and privacy policies. Their
free allowances aren't part of Cloudflare's free plan, and Talorys never
switches you to a paid plan.

Before you pick Keenable: it logs the queries it receives, with or without a key.
Without a key its limit is per IP address, and Workers share outgoing addresses,
so you can reach it sooner than your own use suggests. Setting `KEENABLE_API_KEY`
avoids that shared limit.

Both keyless providers suit an owner who doesn't want another account. You.com
allows 100 keyless queries a day. Keenable's keyless limit is hourly, so a burst of
research in chat doesn't use up the whole day.

## Turning it on

1. Create an API key with the provider. You.com and Keenable can skip this step
   and step 2: they work without a key, so you can pick them in step 3 right after
   installing.
2. Store it as a Worker secret (it takes effect right away):

   ```bash
   npx wrangler secret put TAVILY_API_KEY   # or EXA_API_KEY, YDC_API_KEY or KEENABLE_API_KEY; add -c wrangler.standalone.jsonc for a one-Worker deploy
   ```

3. In **Settings → Integrations → Web search**, pick the provider. Tavily and Exa
   can't be selected without a key.
4. Choose what happens before each search:
   - **Ask me first** (default): the query appears on an approval card and is
     sent only after you approve it. The results reach the model on your next
     message, so reply (for example "go on") after approving.
   - **Search without asking**: searches run at once and appear in the chat's
     tool activity.

To turn it off, pick **Off**. To remove a key, run
`npx wrangler secret delete TAVILY_API_KEY`.

## What is sent and returned

- Only the query, with fixed options, goes to one fixed endpoint
  (`https://api.tavily.com/search`, `https://api.exa.ai/search`, for You.com
  `https://ydc-index.io/v1/search` with a key or `https://api.you.com/mcp/free`
  without one, and for Keenable `https://api.keenable.ai/v1/search` with a key or
  `https://api.keenable.ai/v1/search/public` without one). The tool never opens pages, so the model can't make the Worker
  request a URL of its choosing.
- Without a key, You.com is reached through its free MCP server: one `tools/call`
  to the `you-search` tool, with the query and fixed options. Once `YDC_API_KEY`
  is set, Talorys uses the search API instead. Requests to You.com send
  `User-Agent: youdotcom-integration/rociiu-talorys`; nothing is sent to
  You.com unless you pick it, and never to anything run by Talorys developers.
- Requests to Keenable send `X-Keenable-Title: Talorys`, with or without a key.
- Up to 5 results come back as a title, link, short excerpt (500 characters)
  and, when known, a date. Only http(s) links are kept.
- At most 2 searches per chat turn, within the usual tool-call limit. Scheduled
  routines never search.
- The activity log records the provider and the outcome, not the query.

## Privacy

A search query leaves your account. The tool description and system prompt
tell the model to write short, general queries without your name, notes,
memories or other personal details, but a model can still get this wrong,
especially if a note or a search result contains instructions meant to trick
it. That is why the default asks before each search. See
[security.md](security.md#web-search).

A backup import never changes this setting, and keys are never exported.

# A bot's site

The SDK serves a bot's built static site (`webDist`) but doesn't decide what is on it. These optional parts save
writing the common pages. They are [Astro](https://astro.build) components, so the bot needs `astro` in its dev
dependencies (it only builds the site: a production install doesn't bring it).

```astro
---
import BotLanding from "@disorganizeddotnet/joysticktv-bot-sdk/site/BotLanding.astro";
import { docs, info, site, theme } from "../../../src/info";
---
<BotLanding info={info} theme={theme} docs={docs} site={site} />
```

| Component | Page |
|---|---|
| `site/BotLanding.astro` | The front page: what the bot does, its steps, its commands table (from `commandDocs`), its overlay. The default slot takes the bot's own panels; slot `showcase` sits under the hero |
| `site/ControlPage.astro` | The streamer's control page over the control API: settings, pause, blocked viewers, links, replacing the link. The default slot takes the bot's own panels, which run its actions with `controlClient()` from `site/theme` |
| `site/Installed.astro` | Where an install ends: the control link (taken from the address, then removed from it) and the bot's other links |
| `site/Legal.astro` | Terms and privacy pages, from a few lines about what the bot stores and shows |
| `site/Layout.astro` | The page frame the others use, for a bot's further pages. `bespoke` gives a page the bot's own colours |
| `site/BotIcon.astro`, `site/Icon.astro` | The bot's icon tile and the line icons |

`site/theme` has the types (`Theme`: a bot's colours, fonts and icon; `Site`: the operator's own additions) and the
control page's helpers. `site/reload` reloads an overlay left open in OBS when the bot is updated.

Every page takes `site`, all of it optional: links in the header, footer and next to the install button, and a tip
jar on the front page.

```ts
export const site: Site = {
  nav: [{ label: "Setup guide", href: "https://bots.example/guide/" }],
  foot: [{ label: "More bots", href: "https://bots.example" }],
  hero: [{ label: "All bots", href: "https://bots.example" }],
  tipJar: { handle: "YourJoystickName" },
};
```

The pages load their fonts from Google Fonts, and the privacy page says so. A bot that wants none of this writes its
own pages: nothing in the SDK depends on them.

## Behind CloudFront

`@disorganizeddotnet/joysticktv-bot-sdk/cloudfront` is a ready-made `clientIp` for a bot behind Amazon CloudFront and
a reverse proxy, so the per-visitor rate limit counts visitors and not the proxy:

```ts
import { keepCloudFrontRangesFresh, visitorIp } from "@disorganizeddotnet/joysticktv-bot-sdk/cloudfront";

const bot = createBot({ ..., clientIp: visitorIp });
bot.start();
keepCloudFrontRangesFresh(bot.rt.log);
```

`visitorIp` reads `CloudFront-Viewer-Address`, and only when the request really came from one of CloudFront's
addresses (the last entry your proxy wrote in `X-Forwarded-For`). The proxy must write that header itself and should
only let CloudFront through; without such a proxy, don't use it. `keepCloudFrontRangesFresh` fetches AWS's published
list at start and once a day (logged as `cloudfront.ranges_refreshed`); the list shipped in the package is what it starts from
and falls back to, and a bad answer never replaces the list in use.

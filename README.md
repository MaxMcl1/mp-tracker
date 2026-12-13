# MP Tracker

Enter a postcode, constituency or MP's name to see what a UK MP is doing in the House of Commons:

- **Votes**: every Commons division they voted in, with the result
- **Debates**: debates they spoke in, linked to Hansard
- **Written questions**: questions they asked ministers, with the answers
- **Early day motions** they tabled or signed
- **Registered interests**: the Register of Members' Financial Interests
- **Social media**: links to every account on their Parliament profile, with recent posts shown live for Bluesky and Mastodon

## How it works

It's a static site (plain HTML, CSS and JavaScript, no build step and no server). The browser calls these public APIs directly, all of which allow cross-origin requests:

| Data | API |
| --- | --- |
| Postcode/constituency lookup, MP profile, contact & socials, votes, debate contributions, EDMs, interests | `members-api.parliament.uk` |
| Written questions | `questions-statements-api.parliament.uk` |
| Bluesky posts | `public.api.bsky.app` |
| Mastodon posts | the MP's own Mastodon instance |

`hansard-api.parliament.uk` and `interests-api.parliament.uk` don't allow browser calls, so the members API's equivalents are used instead.

X, Facebook and Instagram don't let third parties show posts without paid or approved API access, so those appear as links only.

Share a specific MP with `?mp=<member id>`, e.g. `?mp=172`.

## Run locally

```sh
python3 -m http.server 8000
# open http://localhost:8000
```

## Hosting

Any static host works. On GitHub: Settings → Pages → Deploy from branch → `main` / root.
(GitHub Pages on a private repo needs a paid plan; make the repo public or use Netlify/Cloudflare Pages.)

Data: UK Parliament, [Open Parliament Licence](https://www.parliament.uk/site-information/copyright-parliament/open-parliament-licence/). Not affiliated with Parliament.

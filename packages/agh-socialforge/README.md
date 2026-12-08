# SocialForge

## What this is

SocialForge turns a monthly social media calendar into platform-ready posts while keeping brand photos pixel-faithful: calendar parsing, asset matching, image and video generation around the untouched brand asset, per-platform copy adaptation with a compliance check, a review gallery, and a delivery package with a manifest and C2PA provenance.

The package publishes the plugin's 21 skills through `ctx.skills.register` and two tools through `ctx.tools.register`: `deliverables-ui` and `skill-helper`.

## Installation

```bash
agh package add agh-socialforge
```

Node.js 20 or newer. Creative generation, gallery rendering and provenance signing run on Python 3.11 with the script dependencies installed by the plugin's setup skill; the two tools in this package run on the Node.js runtime.

## Configuration

| Setting | Default | Purpose |
|---|---|---|
| `SOCIALFORGE_WORKSPACE` | `~/socialforge-workspace` | Root folder that holds brands and months |
| month folder | `<workspace>/<brand>/<YYYY-MM>/` | Holds `review/`, `delivery/` and the generated `deliverables/` |
| `GOOGLE_APPLICATION_CREDENTIALS` | not set | Service-account JSON key used for Vertex AI images |
| `WAVESPEED_API_KEY` | not set | WaveSpeed key used for video generation |

## Getting an API Key / Signing in

Image and video generation call the provider you connect, with your own credentials. Two paths:

- Images on Vertex AI: have an admin create a service account, download its JSON key and point `GOOGLE_APPLICATION_CREDENTIALS` at that file.
- Video on WaveSpeed: create a key in the WaveSpeed dashboard and set `WAVESPEED_API_KEY`.

Keys are read from the environment at run time and stay out of the workspace folder.

## Usage

Ask in plain words, or call a tool by name.

| Call | What it does |
|---|---|
| `deliverables-ui({ brand, month })` | Renders the month's review images, delivery files and manifest into one HTML page and returns its path and link |
| `skill-helper({ request })` | Ranks the plugin's skills against a request and returns the closest matches |
| `skill-helper({ list: true })` | Lists every skill the plugin publishes |

Skills you will reach for most: `parse-calendar` for the month's calendar, `match-assets` for brand photos, `compose-creative` for the visual, `adapt-copy` for per-platform copy, `create-previews` for preview cards, `finalize-month` for the delivery package.

## Permissions and safety

- The tools read the workspace folder and write only under `<month>/deliverables/`.
- Paid generation is quoted before any provider call, and the quote waits for your approval.
- Keys stay in environment variables and are never written by the tools.
- Brand source photos are read for compositing and are left unmodified.

## Troubleshooting

- **Month folder not found.** Check `SOCIALFORGE_WORKSPACE`, the brand folder name and the `YYYY-MM` month name; the `tried` field of the result lists every path that was probed.
- **The deliverables page looks empty.** Confirm that `review/` holds images and `delivery/` holds files, then run the tool again.
- **A request does not reach the right skill.** Run `skill-helper({ list: true })` first, then call the matched skill by name.

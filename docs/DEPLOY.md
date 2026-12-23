# Putting Freeman Market on freeman.solarae.io

The site is a folder of static files (`app/dist`). There is no server, database or secret to set up.
Any static host works. APV chose **freeman.solarae.io**, and `solarae.io` already runs on Vercel
(see the `apv022/solarae-site` README), so a second Vercel project is the shortest route.

**Status:** the code is on `master` (December 23, 2026). APV put the site online the same day from
their own Vercel account, and the live `BUILD_HASH.json` matched a local build. The steps below are for the record.

## Vercel (recommended)

`vercel.json` in the repo root holds every build setting. Leave the import screen's defaults alone.

1. In Vercel: **Add New > Project**, import `apv022/freemanmarket`, press **Deploy**.
   From then on Vercel publishes every push to `master`.
2. In the new project: **Settings > Domains > Add**, type `freeman.solarae.io`.
3. DNS depends on who runs the nameservers of `solarae.io`:
   - **Vercel:** nothing to add. Vercel makes the record itself.
   - **Anyone else:** add the one record that the Domains page shows:

     | Type | Name | Value |
     |---|---|---|
     | CNAME | `freeman` | the target shown on that page (each project gets its own) |

   HTTPS turns on by itself a few minutes after the record is seen.
4. Check it: `sh scripts/check-live.sh https://freeman.solarae.io`

To look at a branch before it is public, use its preview deployment. New projects ask for a Vercel
login on previews by default, so only the account owner can open them. A buyer's phone can't.

To roll back: **Deployments**, pick the last good one, **Promote to Production**. Open orders and keys
live on each phone and are not touched.

## Any other static host

```sh
cd app && npm ci --ignore-scripts && npm run build
# upload everything inside app/dist
```

Needs: HTTPS, and `sw.js`, `index.html` and `app.js` served without long caching. All links are
relative and use `#` routes, so a subfolder works as well as a domain root and no rewrite rules are needed.

## Moving to another address

Keys, listings and sales are stored per web address. A phone set up on one address starts empty on
another. Pick the final address first, then set up the seller phone there. A printed QR points at the
address it was made on.

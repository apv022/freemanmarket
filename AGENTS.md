# Freeman Market contributor guide
Read TASKS.md, docs/PLAN.md and docs/THREAT_MODEL.md. Work on a dedicated branch, check existing branches and PRs, preserve others' work, update TASKS with each slice. No force push, tags, deployment or release. Inspect workflows and run the full suite before push. Sol is read-only, propose changes here. Freeman is AGPL-3.0-only. Check provenance and pin dependencies.

Go 1.24+, gofmt, plain embedded HTML/CSS/JS (and static Nostr PWA under `app/`). Keep guest and owner routes disjoint, bound and escape all input, check actors and revisions server-side. No log of keys, credentials, addresses, chat or request bodies. No custom cryptography, custody, in-app spending keys, escrow, real customer data or spending authority. Buyers may pay a seller's own external wallet directly; automated tests must use regtest, signet, stagenet or fakes only (never real funds). Require outside review before wallet or escrow activation. Distinguish statements from observations. Test UI with keyboard, mobile, desktop and both color schemes.

Run `go vet ./...`, `go test -race ./...`, `sh scripts/build.sh`. Set FM_BITCOIN_BIN and FM_MONERO_BIN for real isolated regtests. In fresh clone run `FM_DEMO_UNPAIRED=1 sh scripts/demo.sh`, then `cd e2e/ui && npm ci && FM_DEMO_UNPAIRED=1 npm run smoke`. Record unavailable coverage explicitly.

Freeman on Sol, the relay groups and where a listing may go: [docs/SOL.md](docs/SOL.md). Its rules on private listings have tests, keep them passing.

**Start with [docs/HANDOFF.md](docs/HANDOFF.md) for the phone app in `app/`.** Its checks are `npm run test:unit`, `npm run test:chaos`, `npm run test:orders`, `npm run test:ln` and `npm run test:phones`. Commit under the owner's git identity with no AI credit lines. Keep HANDOFF.md, TASKS.md and this file current with each push. Never merge to `master` or put the site online without the owner's yes.

Sol SDK 0.3.39 uses a followed publisher channel for the direct 0.1.1 transition. Run the disposable channel tests in docs/SOL.md before considering release. Keep hosted access and data paths unchanged. Official signing and distribution remain pending.

Keep prepare as the nonpublishing default. Offline mode verifies public records without access to publisher secrets.

Keep the public-record adoption gate in sol/verify-bridge.sh separate from the signing step.

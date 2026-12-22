# Freeman Market contributor guide
Read TASKS.md, docs/PLAN.md and docs/THREAT_MODEL.md. Work on a dedicated branch, check existing branches and PRs, preserve others' work, update TASKS with each slice. No force push, tags, deployment or release. Inspect workflows and run the full suite before push. Sol is read-only, propose changes here. Freeman is AGPL-3.0-only. Check provenance and pin dependencies.

Go 1.24+, gofmt, plain embedded HTML/CSS/JS. Keep guest and owner routes disjoint, bound and escape all input, check actors and revisions server-side. No log of keys, credentials, addresses, chat or request bodies. No custom cryptography, custody, mainnet, real customer data or spending authority. Test funds only. Require outside review before wallet or escrow activation. Distinguish statements from observations. Test UI with keyboard, mobile, desktop and both color schemes.

Run `go vet ./...`, `go test -race ./...`, `sh scripts/build.sh`. Set FM_BITCOIN_BIN and FM_MONERO_BIN for real isolated regtests. In fresh clone run `FM_DEMO_UNPAIRED=1 sh scripts/demo.sh`, then `cd e2e/ui && npm ci && FM_DEMO_UNPAIRED=1 npm run smoke`. Record unavailable coverage explicitly.

# Star curator

A page for triaging a large set of starred GitHub repos, plus a small script that moves the data between GitHub and the page.

- `index.html`: the page. Tiles, list, gallery and insights views; sort by last commit, commits per month, contributors, stars, language and more; mark each repo Keep, Review or Drop; manage Star Lists; add notes and colour or emoji tags.
- `stars-sync.mjs`: a [Bun](https://bun.sh) 1.1+ script with no dependencies. `package.json` adds `bun run pull` and `bun run apply` shortcuts. It reads your stars and lists from GitHub, and later applies the changes you made on the page.

## Workflow

1. Sign in with `gh auth login`, or set `GITHUB_TOKEN`.
2. Pull your stars:

   ```bash
   bun stars-sync.mjs pull
   ```

   This writes `stars.json`, with repo metrics, 12 months of commit counts, contributor counts and your Star Lists. Allow a few minutes for 1,000 stars.
3. Load `stars.json` on the page and curate.
4. Open **Sync plan**, download `star-curator-plan.json`, and preview it:

   ```bash
   bun stars-sync.mjs apply star-curator-plan.json
   ```

5. Apply it:

   ```bash
   bun stars-sync.mjs apply star-curator-plan.json --yes
   ```

6. Pull again and load the new `stars.json`.

The script changes only what differs: it creates, renames and deletes lists, moves repos between lists, and unstars repos marked Drop. Repos you keep keep their original starred date. A delete-everything-and-restar approach would reset every starred date to today.

Before it changes anything, `apply --yes` saves your current lists to `star-curator-backup-<time>.json`. It also writes a log of every change to `star-curator-apply-<time>.json`.

Notes, tags and Keep or Review verdicts stay on the page, because GitHub has nowhere to store them. When you're signed in, the page saves them privately to your account. Otherwise it saves them in this browser. Use **Load stars → Download backup** to keep a copy.

## Options

```bash
bun stars-sync.mjs pull [--out stars.json] [--months 12] [--no-contributors] [--batch 15]
bun stars-sync.mjs apply <plan.json> [--yes] [--delay 1100]
```

`--delay` is the pause between write calls, in milliseconds. GitHub rate-limits rapid writes, so keep it near one second.

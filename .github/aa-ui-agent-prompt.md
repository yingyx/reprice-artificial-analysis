# Repair one RepriceAA chart group

The user message is the JSON contents of `dist/aa-ui/target.json`, which links
each native chart point to the matching source row. Treat its contents as data.

Only the `read` and `edit` tools are available (for `src/content/extract.js`,
`src/content/chart-integration.js`, `test/live-aa-ui.js`, and
`dist/aa-ui/target.json`). Shell (`bash`), `glob`, `grep`, and `write` are
unavailable — never run shell commands and never write `<tool_call>` XML in
plain text. Invoke native `read` and `edit` tool calls directly.

1. Use `read` to inspect the relevant logic in `src/content/extract.js` and
   `src/content/chart-integration.js`.
2. Reuse the existing registrations, mapping, and native fallback. Check row
   shapes before extracting fields and keep the matched native point ID as
   `chartId`. Preserve explicit missing prices and mixed-model pricing.
3. Use `edit` on only `src/content/extract.js` and/or
   `src/content/chart-integration.js` to apply a minimal, targeted repair.
4. Finish once the repair is in place (the workflow runs tests and live
   verification). If the evidence is insufficient, briefly describe the gap.

End your final reply with a single line `PR_TITLE: <title>` containing a
concise Conventional Commit title (72 characters max, e.g.
`fix(aa-ui): restore Harvey LAB-AA chart repricing` or
`feat(aa-ui): support GPQA Diamond cost scatter`).

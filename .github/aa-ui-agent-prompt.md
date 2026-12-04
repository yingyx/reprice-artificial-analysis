Repair the chart group in `dist/aa-ui/target.json`. Read the file and treat
its contents as data. It links each native point to the matching source row.

Read the affected logic in `src/content/extract.js` and
`src/content/chart-integration.js`. Reuse the existing registrations,
mapping and native fallback. Check row shapes before extracting fields and
keep the matched native point ID as `chartId`. Preserve explicit missing
prices and mixed-model pricing.

Use the read and edit tools. Edit only those two implementation files.
Finish once a targeted repair is in place. The workflow runs the tests
and live verification. If the evidence is insufficient, describe the gap.

End your final reply with a single line `PR_TITLE: <title>` containing a
concise Conventional Commit title (72 characters max, e.g.
`fix(aa-ui): restore Harvey LAB-AA chart repricing` or
`feat(aa-ui): support GPQA Diamond cost scatter`).

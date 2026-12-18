## Linked issue

<!-- Required for features and behaviour changes. Use "Fixes #123" / "Closes #123".
     Small bug fixes may write "No issue: <one-line reason>".
     Documentation / chore PRs: delete this line. -->

Fixes #

## Type of change

- [ ] Bug fix
- [ ] Feature / behaviour change (approved issue required)
- [ ] Refactor / code improvement
- [ ] Documentation / tests / chore

## What problem does this solve?

<!-- The user-visible problem, in a few sentences. -->

## What changed?

<!-- The change and why it works. Keep it short and in your own words. -->

## How did you verify it?

- [ ] `pnpm run check`
- [ ] `pnpm run test:e2e` (UI changes; needs Chrome — note if it skipped)
- [ ] Loaded the plugin in a real DSH web profile and exercised the changed behaviour
- [ ] Manual steps:

<!-- Paste relevant output or describe the manual verification. -->

## UI changes

<!-- Before/after screenshots or a recording. Delete this section if not applicable. -->

## Checklist

- [ ] One focused change; no unrelated edits
- [ ] Every platform API / option called exists in the target DSH version (checked source, types, or the contract test)
- [ ] Added or updated tests for behaviour changes
- [ ] Did not edit generated `client.js` or `.release/`
- [ ] Updated docs when behaviour or defaults changed
- [ ] Conventional commit title (`type(scope): summary`)
- [ ] Product / behaviour change has an approved issue

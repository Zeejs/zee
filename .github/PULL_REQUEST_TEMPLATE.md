## Summary

<!-- Describe what this pull request changes and why. -->

## Related Issues / Packages

- Fixes / Relates to: #
- Affected package(s): `@zee-js/...`

## Architectural & Quality Checklist

- [ ] `@zee-js/zee` core remains free of runtime dependencies (`dependencies` empty).
- [ ] All relative imports inside `packages/*/src/` keep `.ts` extensions (`rewriteRelativeImportExtensions` compatible).
- [ ] Aligned with Zee's ElysiaJS-based compositional plugin model and [ADRs](/docs/architecture-decision-records.md).
- [ ] Added or updated tests covering new behavior and edge cases.
- [ ] Added a Changeset (`npm run changeset`) for user-facing package changes (or confirmed internal/docs-only change).
- [ ] Updated relevant docs (`README.md`, package `README.md`, `/docs/*`, or `CHANGELOG.md`).

## Verification Results

Run and verify all checks locally before requesting review:

```bash
npm run review:pr -- --strict
npm run typecheck:packages
npm run build:packages -- --clean
npm run test:node
npm run test:bun
npm run verify:dist
```

- [ ] `npm run review:pr -- --strict` passed with 0 critical/high findings
- [ ] `npm run typecheck:packages` passed
- [ ] `npm run test:node` & `npm run test:bun` passed
- [ ] `npm run verify:dist` passed on both Node.js and Bun

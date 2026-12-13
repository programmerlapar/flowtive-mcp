# Releasing

Releases are manual. CI does not publish packages, create tags, or require an npm token.

1. On a clean checkout, install Node.js 20 or later and Yarn Classic 1.22.22. Run
   `yarn install --frozen-lockfile --ignore-scripts`, `npm test`,
   `yarn audit --level high`, and `npm pack --dry-run`. Review the packaged files,
   the dependency audit, and the [CI results](https://github.com/programmerlapar/flowtive-mcp/actions) before proceeding.
2. Update the version in `package.json` and the server version in `src/index.ts`
   together. Summarize user-facing changes, compatibility, and any migrations in the
   release notes. Commit the changes and wait for CI to pass.
3. Create and push a matching tag, for example `v0.1.1`, and create a GitHub
   release with those notes. Verify that the GitHub `npx` command in the README
   works against that tag before announcing it.
4. To publish to npm, first confirm ownership of the `@flowtive` scope and npm
   authentication. From the tagged commit, run `npm publish --access public`.
   Configure npm trusted publishing and use `--provenance` when the repository's
   publishing environment supports it. Verify `npm view @flowtive/mcp` and the
   npm-based `npx` command after publication.

Do not reuse a published version or claim npm installation works before the package
is published. Publishing and pushing tags are separate, deliberate maintainer actions.

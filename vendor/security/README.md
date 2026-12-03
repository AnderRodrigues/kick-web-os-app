# Build-tool security backports

These archives contain local backports, not publisher-issued releases. They
are used only by the webOS development CLI and are not included in the TV IPK.

- `braces` 3.0.4-security.2 starts from registry 3.0.3 and backports the bounded
  parser and AST traversal from [PR 72](https://github.com/micromatch/braces/pull/72),
  commit `28d440b5dd449dbf1fe6f3506cf94ecca4d02660`. Brace and parenthesis nesting
  is limited to 100; lower caller limits remain effective, larger limits cannot
  remove the cap, and cyclic expansion parents are rejected.
- `sprintf-js` 1.1.4-security.1 starts from registry 1.1.3 and backports
  [PR 239](https://github.com/alexei/sprintf.js/pull/239), commit
  `438195c605fde3e4ff0bb155d2418f7d0171490a`, including its regenerated minified
  browser distribution. Numeric precision is capped at 100; zero significant
  digits become one. Ordinary formatting and string truncation are retained.

Both upstream changes were unmerged when pinned on 18 October 2026. The original
MIT and BSD-3-Clause licenses remain inside the respective archives. Replace
the backports when suitable official fixes are released.

`provenance.json` pins the original registry SHA-512 integrity, every replacement
file's SHA-256, upstream commits and final archive SHA-256. Rebuild and verify:

```sh
python3 vendor/security/build_backports.py
npm ci
npm test
```

`test-build-deps.cjs` checks the installed CLI dependency graph with hostile
patterns, proxy trust inputs and asynchronous precision payloads under Node's
default uncaught-exception policy. It exercises both sprintf entry points and
the two minimatch dependency generations. No vulnerability is suppressed.

## rimraf 2 compatibility shim

`rimraf-2.7.1-compat.1.tgz` is local code, not a fork. `fstream` and `temp` need
rimraf 2, whose glob 7 → minimatch 3 chain carries GHSA-g3hv-75wg-m249 with no
3.x fix (fixed only in minimatch 11.0.1). Both callers pass literal paths, so the
shim keeps the rimraf 2 API (`rimraf(path, [opts], cb)`, `rimraf.sync`) on
`fs.rm`/`fs.rmSync` with `recursive`, `force` and `maxBusyTries` → `maxRetries`,
and drops glob expansion. Source: `rimraf-2-compat/`. Rebuild with
`npm pack ./vendor/security/rimraf-2-compat --pack-destination vendor/security`;
archive SHA-256 `1e67ce92a0029eab59cb0612a6332658dd1d946b4448853846e4aa7284207339`.

The CLI's own rimraf 6 is overridden to glob 14.0.7 (minimatch 11) for
GHSA-3g3m-2fjr-6pw4 and GHSA-qxr8-q827-836c. Remove the shim when fstream/temp
drop rimraf 2.

## Version overrides

Other fixes come from official releases, pinned through `overrides` in
`package.json` for `@webos-tools/cli` because the CLI or its dependencies still
request vulnerable ranges:

| Package | Pinned | Requested by | Advisories |
|---|---|---|---|
| `tar` | 8.1.0 | `@webos-tools/cli` ^7.5.22 | node-tar symlink, PAX header and resource-exhaustion advisories (fixed after 8.0.1) |
| `terser` | 5.51.4 | `@webos-tools/cli` 5.48.0 | GHSA-6jpm-p5cq-9q44 |
| `cross-spawn` | 7.1.2 | `execa` ^7.0.3 | GHSA-ghv9-86vm-4v8m |
| `minimatch` | 11.0.10 | `glob` ^11.0.5 | GHSA-cf2h-pxjq-68xw, GHSA-c859-jr93-m5j4, GHSA-hqmv-qgp3-jx75 |
| `glob` | 14.0.7 | `rimraf` ^13.0.3 | GHSA-3g3m-2fjr-6pw4, GHSA-qxr8-q827-836c |

`tar` 8 is a major version above the CLI's range; `npm run package` was checked
to produce a valid IPK with it. `test-build-deps.cjs` reads the expected glob
version from the override. Drop an override once its requester asks for a fixed
version itself.

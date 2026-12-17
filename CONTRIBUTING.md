# Contributing

Bug reports and pull requests are welcome. Include host and plugin versions, reproduction steps, and the expected result. Redact credentials and private conversation content from reports.

Use Node `^22.19.0 || >=24.0.0` and run `npm run check` before submitting code. Edit `src/client/client.template.js` or `src/core/*.mjs`, rebuild the generated `lib/client.js`, and include it with the change. Build and tests need no installed npm dependencies.

For host lifecycle or selection changes, also run `node tools/verify-host.mjs /absolute/path/to/host/node_modules [/absolute/path/to/dsh-client-ui-slots]` against the host version being supported. Host `0.3.0-rc.2+` (verified on `0.3.0-rc.2` and `0.3.0-rc.3`) ships `@deepseek-ai/dsh-client-ui-slots/lib/client.js` inside `node_modules`, so a single argument works directly; pass the optional second argument only for older hosts (such as `0.2.1`) that bundle `SlotCore` into the web frontend or when overriding the slots package directory. Record actual desktop verification separately from simulated tests.

## Versioning

Starting from `26.12.17`, regular and feature releases use date-based versions `YY.MM.DD` (omit leading zeros on single-digit months/days, e.g. `27.1.5`, so `package.json` remains valid SemVer for `pnpm` and `dsh-plugin-manager`). Emergency releases for critical bugs use the `fixN` suffix on the GitHub Release/tag (for example `26.12.17fix1` / `v26.12.17fix1`); because `pnpm` and `dsh-plugin-manager` require `package.json` `"version"` to satisfy `semver.valid()`, keep `package.json` `"version"` SemVer-compatible (e.g. `26.12.17+fix1` or a SemVer increment) when publishing a hotfix.

Release packaging uses macOS BSD tar: `npm run package` writes `dsh-model-navigator-<version>.tgz`, an identical copy named `dsh-model-navigator.tgz`, and a SHA256SUMS that lists both. Attach all three to the GitHub Release. The plugin directory entry links to `releases/latest/download/dsh-model-navigator.tgz`, so new releases reach the directory without editing the entry. GitHub resolves `latest` to the newest release that is not a draft or prerelease, so publish test builds as prereleases. A release without the version-free tarball breaks the directory link.

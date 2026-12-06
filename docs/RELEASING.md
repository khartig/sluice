# Releasing

sluice is published to npm as `sluice-relay`. The command it installs is
`sluice`. `.github/workflows/release.yml` publishes a version when a
GitHub Release is published, as Adhal's does.

A release is always a commit on `main`. Work reaches `main` through a
pull request, so CI runs on it before it lands: the workflow runs on pull
requests and on pushes to `main`, not on pushes to other branches. The
tag goes on `main` after the merge.

## Once: the first version, and trusted publishing

npm lets a package trust a GitHub workflow only after the package
exists, so the first version was published by hand. 0.1.0 went out that
way on 2026-12-05, from the `v0.1.0` tag. It has no provenance
attestation. Every version after it does.

npm stages the first publish of a new package rather than publishing it:
`pnpm publish` creates the package with a public placeholder version,
`0.0.0-stage`, and holds the real version until a maintainer approves it
with two-factor authentication (`npm stage list`, then approve it on
npmjs.com or with `npm stage approve`). The placeholder stays in the
version list for good; `latest` moves to the approved version. Until the
search index catches up, the package doesn't show in npm's search, but
https://www.npmjs.com/package/sluice-relay reaches it.

What's left, once:

1. **Make the repository's `npm` environment** (GitHub: Settings →
   Environments → New environment, named `npm`), and add yourself as a
   required reviewer. Then every publish waits for your approval.

2. **Add the trusted publisher on npm, shortly before the next
   release.** A new trusted publisher expires if it doesn't publish
   within 2 days, so add it on the day of the release, not ahead of it.
   On https://www.npmjs.com/package/sluice-relay, open Settings → Trusted
   publishing → GitHub Actions, with:
   - organization or user: `khartig`
   - repository: `sluice`
   - workflow filename: `release.yml`
   - environment: `npm`

   and tick direct `npm publish`. A new trusted publisher allows only
   staged publishing by default, and `release.yml` publishes directly,
   then checks that npm serves the tarball it packed, which a staged
   version isn't.

3. **Turn off token publishing** in the same settings ("Require two-factor
   authentication and disallow tokens"), so the workflow is the only way
   a version gets published.

4. **Optionally, deprecate the placeholder,** so nothing installs it by
   name: `npm deprecate sluice-relay@0.0.0-stage "placeholder from
   staged publishing"`.

5. **Publish a GitHub Release for v0.1.0, and approve its `publish`
   job,** to give 0.1.0 a GitHub attestation. npm's provenance can't be
   added to a version already published, but `pnpm pack` is
   reproducible: packing the tag gives the same bytes npm serves
   (checked 2026-12-05, both `sha512-YK5YWnFG…`). So the job packs the
   tag, attests that tarball, skips publishing, since 0.1.0 is on npm,
   and its integrity check passes. Then it fails, as expected, at the
   provenance check, because a version published by hand has none, and
   the tarball and `SHA256SUMS` are not attached. The `sbom` job attaches
   the SBOM. After that, `gh attestation verify` passes on npm's 0.1.0
   tarball. This is the only version whose `publish` job should fail.
   Step 1 has to come first, or nothing makes the job wait. The trusted
   publisher isn't needed for it, since nothing is published.

## Each version

1. On a branch, bump `version` in `package.json`, commit, and open a
   pull request.
2. Wait for CI to pass on it, both dependency scans included. Then merge.
3. Tag the merge result on `main` and push the tag:

   ```sh
   git checkout main
   git pull --ff-only
   git tag -a v<version> -m "sluice-relay <version>"
   git push origin v<version>
   ```

4. Publish a GitHub Release for the tag. The release notes list any
   dependency exceptions in force (DEPENDENCY-POLICY.md). For the first
   version after 0.1.0, add the trusted publisher first, the same day
   ("Once", step 2).
5. Approve the `publish` job when it waits on the `npm` environment.
   It checks the tag against `package.json`'s version, and fails if they
   differ.

The job packs the tarball once, attests it, publishes it, checks that
npm serves exactly those bytes with a provenance attestation, and
attaches the tarball, `SHA256SUMS`, and a CycloneDX SBOM to the release.
To check a downloaded tarball:

```sh
gh attestation verify sluice-relay-<version>.tgz --repo khartig/sluice
```

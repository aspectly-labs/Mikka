# Mikka engineering template

Build from a reviewed public Mikka commit. The build context comes from
`git archive HEAD`. The image records the source SHA, dependency fingerprints,
system package versions, and the verified capture-tool digests in
`/opt/mikka/engineering`. PostgreSQL comes from a digest-pinned 17.11 image.
The build checks the paired FFmpeg and FFprobe assets against Mikka's existing
capture manifest, including the upstream README and LICENSE.

## Compile without a database

From an installed checkout, run `scripts/engineering-template/template compile`.
It builds the optional subscription worker (when enabled), the installation
artifacts, and typechecks. It does not migrate; it removes Mikka's PostgreSQL
URL settings (including named/prefixed workflow and operations URLs) and
libpq connection overrides. Other build settings are preserved.
This is a native checkout command; it does not build, publish, or certify an
engineering image. `verify` uses this command's build steps after its explicit
local database setup; only the newly created loopback `*_e2e` target is passed
to that setup, never an inherited unpooled override. The root release command `pnpm build` still includes
the guarded migration step; release admission and rollback are unchanged.

## Build and verify locally

```bash
scripts/engineering-template/build
revision=$(git rev-parse HEAD)
checkout=$(mktemp -d)
git clone --no-local --no-checkout . "$checkout"
git -C "$checkout" checkout --detach "$revision"
docker run --rm --network none --cpus 4 --memory 8g \
  --mount "type=bind,source=$checkout,target=/home/agent/workspace" \
  "mikka-engineering:$revision" bash -ec \
  'mikka-template health && mikka-template install && mikka-template verify'
```

Use a checkout writable by UID 1000. Repeat with a second checkout and container
for an independent database, port namespace, and writable image layer. Run
`pnpm rebuild ffmpeg-static` after the offline install to explicitly exercise
the existing installer against the imported package. For a clean online install
comparison, use a fresh checkout, a fresh store and an empty `XDG_CACHE_HOME` on
the same image, with networking enabled. Time the regular frozen install and
the same verification commands. Report the cold install separately from
provider boot and initial system setup.

If your build network requires an organization CA, set `MIKKA_BUILD_CA_FILE`
to the trusted CA file. BuildKit mounts it during the network steps and leaves
it out of the image.

## Publish and test on Docker Cloud

Use the existing authorized registry and Docker Cloud account. Publish from
the reviewed commit using the registry's normal sign-in and retain the OCI
manifest digest printed by Buildx.

```bash
scripts/engineering-template/build --push "$registry_repository"
sbx --cloud template ls --json
sbx --cloud create --name "$builder" --platform linux/amd64 \
  --cpus 4 --memory 8g --ttl 1h --image-ref "$image_at_digest"
sbx --cloud exec "$builder" mikka-template health
sbx --cloud template save "$builder" "$versioned_name" --capture-mode disk
sbx --cloud template ls --json
sbx --cloud stop "$builder"
sbx --cloud ls
```

Use the returned immutable template ID for both acceptance instances. The
template supplies the Medium resource shape. Use a unique name and a dedicated
checkout on each instance. Transfer the exact public checkout or fetch it
through the normal authorized Git workflow. Apply the provider's per-sandbox
network policy to block dependency download sources before installing, and
verify the blocked access with an outbound probe. Run the same health, install,
rebuild and acceptance commands as above inside each checkout. A private UI
overlay is checked out separately at its authorized SHA when required.

Capture `sbx --cloud inspect` for both instances, timings for cold and templated
boot/setup/install/build on the same shape and commit, and the provider's
compute usage. Stop both instances and confirm their state with
`sbx --cloud ls`. Keep the previous immutable template ID for rollback.

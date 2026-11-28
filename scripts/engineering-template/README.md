# Mikka engineering template

Build from a reviewed public Mikka commit. The build context comes from
`git archive HEAD`. The image records the source SHA, dependency fingerprints,
system package versions, and the verified capture-tool digests in
`/opt/mikka/engineering`. PostgreSQL comes from a digest-pinned 17.11 image.
The build checks the paired FFmpeg and FFprobe assets against Mikka's existing
capture manifest, including the upstream README and LICENSE.

## Start a new engineering Medium

Reuse a released Medium when available. To create a new one from this project's
published template, sign in to the authorized Docker account and run:

```bash
scripts/engineering-template/launch my-engineering-task
scripts/engineering-template/launch my-short-check 5m
```

The launcher selects `mikka-engineering-d59fc45b7` by its immutable template ID
and inherits 4 CPUs and 8 GiB. Without a TTL argument it uses Docker's default
duration and requests stop on timeout. Stop the sandbox when work finishes
and confirm its state with `sbx --cloud ls`.

When creating a sandbox manually, pass
`--template tmpl_001m8j0gkd0rh2q4vc8xhnnbpzq` or select that template in the
Docker Cloud console. The launcher applies only to new sandboxes it creates.

The template is published and two independent Mediums started from it.
Offline installs, PostgreSQL/API checks, and builds passed in local Docker
containers. Full in-guest validation from the Cloud template remains open.
See [the release evidence](https://github.com/aspectly-labs/Mikka/pull/3507)
and [the acceptance issue](https://github.com/aspectly-labs/Mikka/issues/3505).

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

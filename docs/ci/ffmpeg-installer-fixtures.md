# FFmpeg installer: write-failure evidence

The portable cases exercise the actual installer subprocess. One gets an OS
`EISDIR` by trying to open its own temporary directory for writing. Another
injects a stream error with code `ENOSPC`. Neither is evidence that the OS
returned `ENOSPC`. They check exit, no retry, no publication, and staging
cleanup without filling a disk.

The native disk-full case is required on Linux. It writes to the kernel's
[`/dev/full`](https://man7.org/linux/man-pages/man4/full.4.html) after
validating character device 1:7. A missing or incorrect device **fails** the
Linux suite; the fixture never creates, truncates or follows a symlink.
macOS does not open this path or mount a disk image. Its test output explicitly
marks the Linux-only case skipped. Do not record that result as a full Linux
pass or equate a file-size limit (`EFBIG`) with a full filesystem.

For a local acceptance handoff, run both OS-specific checks on the exact
candidate as applicable. The existing Linux gate is `pnpm test:captures`
(integration-18 in `scripts/ci/tasks.json`, on Ubuntu in
`.github/workflows/ui-policy.yml`). Its installer test must report that
**real ENOSPC** passed, not skipped. To inspect only the installer before
the full owning gate, run `node --test scripts/ffmpeg-install.test.mjs`.
No fixture outcome supplants the full candidate gate or final CI.

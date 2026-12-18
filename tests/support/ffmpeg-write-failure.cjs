'use strict'
const fs = require('node:fs')
const { basename, dirname } = require('node:path')
const { Writable } = require('node:stream')

// Linux's full(4) is character device major 1, minor 7 (dev_t 0x107).
// Never create a missing device, truncate a file, or follow a symlink.
const isLinuxFull = stat => stat.isCharacterDevice() && stat.rdev === 0x107
function openLinuxFull({ platform = process.platform, path = '/dev/full', io = fs } = {}) {
  if (platform !== 'linux') throw new Error('A Linux kernel is required for the native ENOSPC fixture')
  const before = io.lstatSync(path)
  if (!isLinuxFull(before)) throw new Error('Linux ENOSPC fixture must be character device 1:7')
  const fd = io.openSync(path, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const after = io.fstatSync(fd)
    if (!isLinuxFull(after) || before.dev !== after.dev || before.ino !== after.ino) {
      throw new Error('Linux ENOSPC fixture changed before use')
    }
    return fd
  } catch (error) {
    io.closeSync(fd)
    throw error
  }
}

// Used only in the throwaway installer subprocess. All other writes and the
// actual installer, HTTP stream, failure classification and cleanup stay real.
function installDownloadWriteFailure(mode) {
  if (!['write', 'write-directory', 'injected-no-space'].includes(mode)) return
  const create = fs.createWriteStream
  fs.createWriteStream = (file, options) => {
    if (basename(String(file)) !== 'download') return create(file, options)
    if (mode === 'write-directory') return create(dirname(file), { flags: fs.constants.O_WRONLY })
    if (mode === 'injected-no-space') {
      return new Writable({
        write(_chunk, _encoding, done) {
          done(Object.assign(new Error('simulated disk full'), { code: 'ENOSPC', syscall: 'write' }))
        },
      })
    }
    const fd = openLinuxFull()
    try { return create(null, { fd, autoClose: true }) }
    catch (error) { fs.closeSync(fd); throw error }
  }
}
module.exports = { openLinuxFull, installDownloadWriteFailure }

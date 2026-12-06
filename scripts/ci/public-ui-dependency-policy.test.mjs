import assert from 'node:assert/strict'
import test from 'node:test'
import {
  auditManifestDependencies,
  auditRepository,
  auditSourceImports,
  isBannedUiLibrary,
} from './public-ui-dependency-policy.mjs'

test('public Mikka manifests and source files contain no banned third-party UI component libraries', () => {
  const { manifestViolations, importViolations } = auditRepository({ allowRetiring: true })
  assert.deepEqual(manifestViolations, [])
  assert.deepEqual(importViolations, [])
})

test('isBannedUiLibrary rejects retired and third-party UI component suites', () => {
  const banned = [
    '@heroui/react',
    '@heroui/styles',
    '@heroui/styles/utilities',
    '@nextui-org/react',
    '@shadcn/react',
    '@shadcn/react/questionnaire',
    '@shadcn/ui',
    '@mui/material',
    '@mui/icons-material',
    '@material-ui/core',
    '@chakra-ui/react',
    '@ark-ui/react',
    'antd',
    '@ant-design/icons',
    '@mantine/core',
    '@headlessui/react',
    '@radix-ui/react-dialog',
    '@ariakit/react',
    'daisyui',
    'flowbite',
    'flowbite-react',
    'primereact',
    '@blueprintjs/core',
    'semantic-ui-react',
    'react-bootstrap',
    'bootstrap',
    'rsuite',
    'vuetify',
    'element-plus',
    'naive-ui',
    'grommet',
    'evergreen-ui',
    'reakit',
    '@fluentui/react-components',
    '@carbon/react',
    '@primer/react',
    '@shopify/polaris',
    '@adobe/react-spectrum',
  ]
  for (const pkg of banned) {
    assert.equal(isBannedUiLibrary(pkg), true, `expected ${pkg} to be banned`)
  }
})

test('isBannedUiLibrary allows approved headless engine and overlay styling dependencies', () => {
  const allowed = [
    'shadcn',
    'shadcn/tailwind.css',
    '@base-ui/react',
    'tailwindcss',
    'tw-animate-css',
    'react',
    'react-dom',
    'zod',
    'hono',
    'drizzle-orm',
    '@mikka/protocol',
  ]
  for (const pkg of allowed) {
    assert.equal(isBannedUiLibrary(pkg), false, `expected ${pkg} to remain allowed`)
  }
})

test('auditManifestDependencies flags banned libraries across all dependency sections', () => {
  const manifest = {
    dependencies: { '@mui/material': '^6.0.0', zod: '^4.0.0' },
    devDependencies: { '@chakra-ui/react': '^3.0.0', '@heroui/styles': '^3.2.6' },
    optionalDependencies: { antd: '^5.0.0' },
    peerDependencies: { '@radix-ui/react-popover': '^1.0.0' },
  }
  const violations = auditManifestDependencies('package.json', manifest, { allowRetiring: false })
  assert.deepEqual(
    violations.map(v => `${v.section}:${v.package}`).sort((a, b) => a.localeCompare(b)),
    [
      'dependencies:@mui/material',
      'devDependencies:@chakra-ui/react',
      'devDependencies:@heroui/styles',
      'optionalDependencies:antd',
      'peerDependencies:@radix-ui/react-popover',
    ],
  )
})

test('auditManifestDependencies never allows retiring root entries in non-root manifests or strict mode', () => {
  const manifest = {
    dependencies: { '@heroui/react': '^3.2.6', '@shadcn/react': '^0.3.1' },
  }
  assert.equal(auditManifestDependencies('package.json', manifest, { allowRetiring: true }).length, 0)
  assert.equal(auditManifestDependencies('package.json', manifest, { allowRetiring: false }).length, 2)
  assert.equal(auditManifestDependencies('apps/frontend/package.json', manifest, { allowRetiring: true }).length, 2)
})

test('auditSourceImports catches static, dynamic, and require imports of banned UI libraries', () => {
  const code = `
    import { Button } from '@mui/material'
    import '@heroui/styles/utilities'
    import { Calendar } from "@heroui/react"
    const q = await import('@shadcn/react/questionnaire')
    const ant = require('antd')
    import { z } from 'zod'
  `
  const violations = auditSourceImports('lib/example.ts', code)
  assert.deepEqual(
    violations.map(v => v.specifier),
    ['@mui/material', '@heroui/styles/utilities', '@heroui/react', '@shadcn/react/questionnaire', 'antd'],
  )
})

"""Publish step of build-template.py, against a fake E2B API (no network, no SDK)."""
import base64
import importlib.util
import io
import copy
from contextlib import redirect_stderr
import hashlib
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from urllib.error import HTTPError

spec = importlib.util.spec_from_file_location('build_template', Path(__file__).with_name('build-template.py'))
bt = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bt)

def mcp_timing(run_id, harness):
    return {'version': 1, 'source': 'mikka_mcp_physical_fetch', 'scope': 'observed_mikka_mcp_children',
            'generationCoverage': 'unverified', 'allFirstPartyHttpComplete': False, 'remoteMcpServerCount': 0, 'childPathAuditVersion': 1,
            'runIdHash': hashlib.sha256(run_id.encode()).hexdigest()[:16], 'harness': harness, 'startedAt': 1010, 'endedAt': 1900,
            'expectedChildren': 1, 'observedChildren': 1, 'closedChildren': 0, 'observedComplete': True, 'childLifecycleComplete': False,
            'rejectedEvents': 0, 'truncated': False,
            'children': [{'child': 1, 'startedAt': 1020, 'closedAt': None, 'lastSequence': 3, 'sent': 1, 'completed': 1, 'lost': 0}],
            'requests': [{'child': 1, 'sequence': 1, 'operation': 'decision_catalogue', 'startedAt': 1040,
                          'endedAt': 1050, 'durationMs': 10, 'status': 200, 'outcome': 'ok'}]}

def bootstrap_acceptance(run_id, harness):
    base = {'version': 1, 'runIdHash': hashlib.sha256(run_id.encode()).hexdigest()[:16],
            'harness': harness, 'outcome': 'ok', 'truncated': False}
    source = 'bootstrap_codex_initialize' if harness == 'codex' else 'bootstrap_claude_start'
    prepared = {**base, 'startedAt': 1000, 'endedAt': 1500, 'ms': 500, 'source': source,
                'phases': [{'name': 'daemon.adapter.cli_init.prewarm', 'startMs': 0, 'endMs': 300, 'ms': 300, 'outcome': 'ok'},
                           {'name': 'daemon.adapter.cli_init', 'startMs': 490, 'endMs': 500, 'ms': 10, 'outcome': 'ok'}]}
    if harness == 'claude_code':
        prepared.update(claimAuthentication='oauth_environment', observedAuthSource='oauth_environment')
    return {'version': 1, 'runIdHash': base['runIdHash'], 'harness': harness, 'source': source,
            'bootstrapSha256': '1' * 64, 'hintSha256': '2' * 64, 'preparationTiming': prepared,
            'startupTiming': {**base, 'startedAt': 1200, 'endedAt': 1600, 'ms': 400, 'phases': []}}


class ReleaseMetadataTests(unittest.TestCase):
    def test_both_coherent_official_actions_identities_keep_release_metadata(self):
        for owner, owner_id in [('alexj11324', '183887963'), ('aspectly-labs', '359279274')]:
            env = {'GITHUB_REPOSITORY': f'{owner}/Mikka', 'GITHUB_REPOSITORY_ID': '1427517699',
                   'GITHUB_REPOSITORY_OWNER_ID': owner_id, 'GITHUB_SHA': 'a' * 40,
                   'MIKKA_RUNTIME_SOURCE': 'b' * 40, 'GITHUB_RUN_ID': '123', 'GITHUB_RUN_ATTEMPT': '2'}
            self.assertEqual(bt.release_metadata(env), {'application': 'mikka-template-release',
                             'sourceCommit': 'b' * 40, 'runId': '123', 'runAttempt': '2'})
            for change in [{'GITHUB_REPOSITORY_ID': '1'}, {'GITHUB_REPOSITORY_OWNER_ID': ''},
                           {'GITHUB_REPOSITORY_OWNER_ID': '359279274' if owner == 'alexj11324' else '183887963'},
                           {'GITHUB_REPOSITORY': 'foreign/Mikka'}]:
                self.assertEqual(bt.release_metadata({**env, **change}), {'application': 'mikka-template-release'})


class FakeResponse(io.BytesIO):
    def __enter__(self): return self
    def __exit__(self, *_): return False

def fake(template):
    calls = []
    def opener(request, timeout):
        calls.append((request.get_method(), request.full_url, request.get_header('X-api-key'), request.data))
        return FakeResponse(b'' if request.get_method() == 'PATCH' else json.dumps(template).encode())
    return opener, calls

def model_receipt(kind='desktop'):
    original = {'claude_code': None, 'codex': None}
    if kind != 'desktop':
        harness = 'claude_code' if kind == 'claude' else 'codex'
        original[harness] = {'path': '/usr/local/bin/' + kind, 'sha256': 'a' * 64}
    added = {harness: {'path': '/opt/mikka/harness/' + harness, 'sha256': 'b' * 64}
             for harness, binary in original.items() if binary is None}
    manifest = {'version': 1, 'kind': kind, 'original': original, 'added': added}
    binaries = {harness: (original[harness] or added[harness])['path'] for harness in original}
    return {'version': 1, 'sourceCommit': 'c' * 40, 'workerSha': 'd' * 40, 'manifest': manifest, 'binaries': binaries,
            'reports': [{'harness': harness, 'installed': True, 'version': None, 'models': ['fixture-' + harness],
                         'modelSlots': [{'slot': 'fixture-' + harness, 'model': 'fixture-' + harness, 'name': 'Fixture'}],
                         'defaultModelSlot': 'fixture-' + harness} for harness in original]}


class ModelSandbox:
    def __init__(self, receipt):
        self.receipt = receipt
        self.manifest = copy.deepcopy(receipt['manifest'])
        self.worker_sha, self.source_commit = receipt['workerSha'], receipt['sourceCommit']
        self.commands = self.files = self
        self.calls = []
        self.exit_code = 0
        self.read_error = None
    def run(self, command, **options):
        self.calls.append(('run', command, options))
        return SimpleNamespace(exit_code=self.exit_code, stdout='/opt/mikka/releases/' + self.source_commit + '/source\n')
    def read(self, path, **options):
        self.calls.append(('read', path, options))
        if path.endswith('worker-source-sha'): return self.worker_sha + '\n'
        if path.endswith('.mikka-original-cli.json'): return json.dumps(self.manifest)
        if self.read_error: raise self.read_error
        assert path == '/home/user/.mikka/preloaded-models.json'
        return json.dumps(self.receipt)
    def kill(self): self.calls.append(('kill',))

class Publish(unittest.TestCase):
    def test_fresh_conservation_command_preserves_order_status_and_closed_failure_phase(self):
        phases = [name for name, _ in bt.ANONYMOUS_WORKER_CHECKS] + ['official_files']
        for failed in [*phases, None]:
            with self.subTest(failed=failed), tempfile.TemporaryDirectory() as directory:
                order = Path(directory) / 'order'
                checks = tuple((phase, '(printf "%s\\n" ' + phase + ' >> "$MIKKA_TEST_ORDER"; exit '
                                + ('23' if failed == phase else '0') + ')') for phase in phases[:-1])
                with patch.object(bt, 'ANONYMOUS_WORKER_CHECKS', checks):
                    command = bt.fresh_conservation_command('claude')
                function = 'python3() { printf "%s\\n" official_files >> "$MIKKA_TEST_ORDER"; return ' + ('23' if failed == 'official_files' else '0') + '; }; '
                result = subprocess.run(['bash', '-c', function + command], capture_output=True, text=True,
                                        env={**os.environ, 'MIKKA_TEST_ORDER': str(order)}, timeout=5)
                self.assertEqual(result.returncode, 23 if failed else 0)
                self.assertEqual(order.read_text().splitlines(), phases[:phases.index(failed) + 1] if failed else phases)
                self.assertEqual(result.stderr, f'mikka-conservation-check-failed {failed} 23\n' if failed else '')
        original = bt.fresh_conservation_command('codex')
        positions = [original.index(command) for _, command in bt.ANONYMOUS_WORKER_CHECKS]
        self.assertEqual(positions, sorted(positions))
        self.assertTrue(all(original.count(command) == 1 for _, command in bt.ANONYMOUS_WORKER_CHECKS))

    def test_conservation_callback_precedes_cleanup_without_replacing_the_error(self):
        observed, killed = [], []
        class Probe:
            def __init__(self): self.files = self.commands = self
            def read(self, *_args, **_options): return '{}'
            def kill(self): killed.append(list(observed))
        def failed_callback(value):
            observed.append(value)
            raise RuntimeError('DO-NOT-LOG-CALLBACK-CONTENT')
        output = io.StringIO()
        with redirect_stderr(output), self.assertRaisesRegex(ValueError, 'official_conservation_invalid'):
            bt.probe_conservation('candidate', 'fixture-key', 'desktop', lambda *_, **__: Probe(), on_diagnostic=failed_callback)
        self.assertEqual(observed, [{'kind': 'desktop', 'stage': 'preload_validation', 'code': 'official_conservation_invalid'}])
        self.assertEqual(killed, [observed])
        self.assertNotIn('DO-NOT-LOG-CALLBACK-CONTENT', output.getvalue())

    def test_conservation_check_diagnostic_accepts_only_one_known_phase_and_original_status(self):
        failure = RuntimeError('private-provider-error')
        failure.exit_code = 1
        for suffix, expected in [('pid_alive 1', 'pid_alive'), ('official_files 1', 'official_files'),
                                 ('private-value 1', None), ('pid_alive 2', None), ('pid_alive 256', None),
                                 ('pid_alive 1\nmikka-conservation-check-failed official_files 1', None)]:
            failure.stderr = 'mikka-conservation-check-failed ' + suffix
            actual = bt.conservation_diagnostic(failure, 'claude', 'fresh_scan')
            self.assertEqual(actual.get('check'), expected)
            self.assertNotIn('private-', json.dumps(actual))
        failure.exit_code = True
        failure.stderr = 'mikka-conservation-check-failed pid_alive 1'
        self.assertNotIn('check', bt.conservation_diagnostic(failure, 'claude', 'fresh_scan'))

    def test_conservation_failure_logs_safe_metadata_before_kill_and_keeps_the_original_exception(self):
        digest = {'entries': 5, 'sha256': 'f' * 64}
        final = {'kind': 'codex', 'policySha256': bt.official_files_guard().finalization_policy('codex')[1],
                 'before': digest, 'after': digest, 'originalBefore': digest, 'originalAfter': digest, 'providerChanges': []}
        change = {'path': '/usr/local/bin/codex', 'kind': 'file',
                  'before': {'sha256': 'a' * 64, 'mode': 0o755}, 'after': {'sha256': 'b' * 64, 'mode': 0o644}}
        secret = 'DO-NOT-LOG-CREDENTIAL-OR-PROVIDER-TEXT'
        failure = RuntimeError(secret)
        failure.__cause__ = ValueError(secret)
        failure.exit_code = 1
        failure.stdout = secret
        failure.stderr = secret + '\nRuntimeError: official_files_changed ' + json.dumps([change]) + '\n' + secret
        output, killed = io.StringIO(), []
        class Probe:
            def __init__(self): self.files = self.commands = self
            def read(self, path, **_):
                return json.dumps(final if path.endswith('ready.json') else {'before': digest, 'after': digest})
            def run(self, *_args, **_options): raise failure
            def kill(self): killed.append(output.getvalue())
        with redirect_stderr(output), self.assertRaises(RuntimeError) as raised:
            bt.probe_conservation('candidate', secret, 'codex', lambda *_, **__: Probe())
        self.assertIs(raised.exception, failure)
        self.assertIs(raised.exception.__cause__, failure.__cause__)
        self.assertEqual(len(killed), 1)
        self.assertIn('mikka-conservation-failed ', killed[0])
        row = json.loads(next(line.removeprefix('mikka-conservation-failed ') for line in output.getvalue().splitlines()
                              if line.startswith('mikka-conservation-failed ')))
        self.assertEqual(row, {'kind': 'codex', 'stage': 'fresh_scan', 'code': 'official_files_changed',
                               'exitCode': 1, 'changes': [change]})
        self.assertNotIn(secret, output.getvalue())

    def test_conservation_diagnostics_accept_only_closed_bounded_metadata(self):
        secret = 'DO-NOT-LOG-SECRET'
        error = RuntimeError(secret)
        error.exit_code, error.stdout = 137, secret
        error.stderr = 'arbitrary stderr ' + secret
        self.assertEqual(bt.conservation_diagnostic(error, 'desktop', 'fresh_scan'),
                         {'kind': 'desktop', 'stage': 'fresh_scan', 'code': 'conservation_failed', 'exitCode': 137})
        error.stderr = 'RuntimeError: official_files_removed ' + json.dumps({'path': '/usr/local/bin/claude'})
        self.assertEqual(bt.conservation_diagnostic(error, 'claude', 'fresh_scan')['missing'], {'path': '/usr/local/bin/claude'})
        row = {'path': '/usr/local/bin/claude', 'kind': 'file', 'before': {'sha256': 'a' * 64}, 'after': {'sha256': 'b' * 64}}
        invalid = [
            {'path': '/usr/local/bin/claude', 'token': secret},
            [dict(row, token=secret)],
            [{**row, 'before': {'token': secret}, 'after': {'token': secret}}],
            [{**row, 'after': {'sha256': secret}}],
            [{**row, 'resolvedSha256': None}],
            [{**row, 'kind': secret}],
            [{**row, 'path': '/' + 'x' * 2048}],
            [row] * (bt.CONSERVATION_DIAGNOSTIC_MAX_CHANGES + 1),
        ]
        for value in invalid:
            code = 'official_files_removed' if isinstance(value, dict) else 'official_files_changed'
            error.stderr = 'RuntimeError: ' + code + ' ' + json.dumps(value)
            with self.subTest(value_type=type(value).__name__):
                actual = bt.conservation_diagnostic(error, 'desktop', 'fresh_scan')
                self.assertEqual(actual['code'], 'conservation_metadata_invalid')
                self.assertNotIn('changes', actual)
                self.assertNotIn('missing', actual)
                self.assertNotIn(secret, json.dumps(actual))
        error.stderr = secret + 'x' * bt.CONSERVATION_DIAGNOSTIC_MAX_BYTES
        actual = bt.conservation_diagnostic(error, 'desktop', 'fresh_scan')
        self.assertEqual(actual['code'], 'conservation_diagnostic_too_large')
        self.assertNotIn(secret, json.dumps(actual))

    def test_conservation_receipt_validation_failures_keep_the_stage_and_cleanup(self):
        killed = []
        class Probe:
            def __init__(self): self.files = self.commands = self
            def read(self, *_args, **_options): return '{}'
            def run(self, *_args, **_options): raise AssertionError('invalid build proof must stop before scanning')
            def kill(self): killed.append(True)
        output = io.StringIO()
        with redirect_stderr(output), self.assertRaisesRegex(ValueError, 'official_conservation_invalid'):
            bt.probe_conservation('candidate', 'fixture-key', 'desktop', lambda *_, **__: Probe())
        row = json.loads(next(line.removeprefix('mikka-conservation-failed ') for line in output.getvalue().splitlines()
                              if line.startswith('mikka-conservation-failed ')))
        self.assertEqual(row, {'kind': 'desktop', 'stage': 'preload_validation', 'code': 'official_conservation_invalid'})
        self.assertEqual(killed, [True])

    def test_conservation_reads_build_receipts_and_rechecks_a_fresh_disposable_image(self):
        calls = []
        digest = {'entries': 5, 'sha256': 'f' * 64}
        final = {'kind': 'codex', 'policySha256': bt.official_files_guard().finalization_policy('codex')[1],
                 'before': digest, 'after': digest, 'originalBefore': digest, 'originalAfter': digest, 'providerChanges': []}
        class Probe:
            def __init__(self): self.files = self.commands = self
            def read(self, path, **options):
                calls.append(('read', path))
                return json.dumps(final if path.endswith(('ready.json', 'fresh-conservation.json')) else {'before': digest, 'after': digest})
            def run(self, command, **options):
                calls.append(('run', command))
                return SimpleNamespace(exit_code=0, stdout=json.dumps(final))
            def kill(self): calls.append(('kill',))
        result = bt.probe_conservation('candidate', 'fixture-key', 'codex', lambda *_, **__: Probe())
        self.assertEqual(result['preloadFinalization'], final)
        self.assertEqual(result['finalization'], final)
        self.assertEqual([call[0] for call in calls], ['read', 'read', 'run', 'kill'])
        self.assertIn('verify /opt/mikka/official-files-before.json --e2b-finalization codex', calls[2][1])

    def test_build_name_must_be_absent_and_never_an_official_alias(self):
        def existing_alias(method, path, api_key):
            if path == '/templates/aliases/mikka-old-claude':
                return {'templateID': 'previous-version', 'public': False}
            raise HTTPError(path, 404, 'Not found', {}, None)
        with patch.object(bt, '_request', side_effect=existing_alias) as request:
            with self.assertRaisesRegex(ValueError, 'template_name_already_exists'):
                bt.assert_new_template('mikka-old-claude', 'fixture-key')
            request.assert_called_once_with('GET', '/templates/aliases/mikka-old-claude', 'fixture-key')
        for name in ('claude', 'codex', 'desktop', '../other'):
            with patch.object(bt, '_request') as request:
                with self.assertRaisesRegex(ValueError, 'template_name_invalid'):
                    bt.assert_new_template(name, 'fixture-key')
                request.assert_not_called()
        with patch.object(bt, '_request', side_effect=HTTPError('https://api.e2b.app/templates/aliases/new', 404, 'Not found', {}, None)) as request:
            bt.assert_new_template('mikka-new-claude', 'fixture-key')
            request.assert_called_once_with('GET', '/templates/aliases/mikka-new-claude', 'fixture-key')
        with patch.object(bt, '_request', side_effect=HTTPError('https://api.e2b.app/templates/new', 503, 'Unavailable', {}, None)):
            with self.assertRaises(HTTPError):
                bt.assert_new_template('mikka-new-claude', 'fixture-key')

    def test_reads_the_completed_anonymous_probe_without_starting_another_node_or_cli(self):
        for kind in bt.KINDS:
            receipt = model_receipt(kind)
            sandbox = ModelSandbox(receipt)
            result = bt.probe_models('tpl1', kind, 'fixture-key', receipt['sourceCommit'], receipt['workerSha'], lambda *_, **__: sandbox)
            expected = receipt['reports'] if kind == 'desktop' else [row for row in receipt['reports'] if row['harness'] == ('claude_code' if kind == 'claude' else 'codex')]
            self.assertEqual(result, expected)
            self.assertEqual([call[0] for call in sandbox.calls], ['run', 'read', 'read', 'read', 'kill'])
            command = sandbox.calls[0][1]
            self.assertIn(bt.ANONYMOUS_WORKER_READY, command)
            self.assertIn('test ! -w /home/user/.mikka/preloaded-models.json', command)
            self.assertIn('test ! -e /home/user/.mikka/worker/device.json', command)
            self.assertNotIn('--probe-models', command)
            self.assertNotIn('node ', command)

    def test_model_receipt_rejects_wrong_release_or_selection_and_incomplete_catalogues(self):
        original = model_receipt('claude')
        changes = [
            lambda row: row.update(version=2),
            lambda row: row.update(version=True),
            lambda row: row.update(sourceCommit='e' * 40),
            lambda row: row.update(workerSha='e' * 40),
            lambda row: row.update(credential='must-not-be-accepted'),
            lambda row: row['manifest'].update(kind='desktop'),
            lambda row: row['manifest']['original']['claude_code'].update(sha256='f' * 64),
            lambda row: row['binaries'].update(claude_code='/opt/mikka/private-claude'),
            lambda row: row['binaries'].pop('codex'),
            lambda row: row['reports'].pop(),
            lambda row: row['reports'][1].update(harness='claude_code'),
            lambda row: row['reports'][0].update(installed=False),
            lambda row: row['reports'][0].update(models=[]),
            lambda row: row['reports'][0].update(modelSlots=[]),
            lambda row: row['reports'][0]['modelSlots'][0].update(slot='not-reported'),
            lambda row: row['reports'][0].update(defaultModelSlot='not-reported'),
            lambda row: row['reports'][0].update(credential='must-not-be-accepted'),
        ]
        for change in changes:
            invalid = copy.deepcopy(original)
            change(invalid)
            sandbox = ModelSandbox(original)
            sandbox.receipt = invalid
            with self.subTest(change=change), self.assertRaises((RuntimeError, ValueError)):
                bt.probe_models('tpl1', 'claude', 'fixture-key', original['sourceCommit'], original['workerSha'], lambda *_, **__: sandbox)
            self.assertEqual(sandbox.calls[-1], ('kill',))

    def test_fresh_worker_and_manifest_cannot_self_attest_a_different_build(self):
        receipt = model_receipt()
        for field in ('source_commit', 'worker_sha'):
            sandbox = ModelSandbox(receipt)
            setattr(sandbox, field, 'e' * 40)
            with self.subTest(field=field), self.assertRaisesRegex(RuntimeError, 'model_receipt_worker_'):
                bt.probe_models('tpl1', 'desktop', 'fixture-key', receipt['sourceCommit'], receipt['workerSha'], lambda *_, **__: sandbox)
            self.assertEqual(sandbox.calls[-1], ('kill',))
        sandbox = ModelSandbox(receipt)
        sandbox.receipt = copy.deepcopy(receipt)
        sandbox.receipt['workerSha'] = sandbox.worker_sha = 'e' * 40
        with self.assertRaisesRegex(RuntimeError, 'model_receipt_worker_mismatch'):
            bt.probe_models('tpl1', 'desktop', 'fixture-key', receipt['sourceCommit'], receipt['workerSha'], lambda *_, **__: sandbox)
        # A matching receipt cannot replace the manifest's official CLI with a
        # private binary, even when both files agree with one another.
        receipt = model_receipt('claude')
        receipt['manifest']['added']['claude_code'] = {'path': '/opt/mikka/private-claude', 'sha256': 'b' * 64}
        sandbox = ModelSandbox(receipt)
        with self.assertRaisesRegex(ValueError, 'official_cli_manifest_invalid'):
            bt.probe_models('tpl1', 'claude', 'fixture-key', receipt['sourceCommit'], receipt['workerSha'], lambda *_, **__: sandbox)
        self.assertEqual(sandbox.calls[-1], ('kill',))

    def test_missing_or_unready_receipt_fails_without_a_cold_probe_fallback_and_still_cleans_up(self):
        receipt = model_receipt()
        for failure in (FileNotFoundError(), PermissionError(), 'not-ready'):
            sandbox = ModelSandbox(receipt)
            if failure == 'not-ready': sandbox.exit_code = 1
            else: sandbox.read_error = failure
            with self.subTest(failure=failure), self.assertRaises((OSError, RuntimeError)):
                bt.probe_models('tpl1', 'desktop', 'fixture-key', receipt['sourceCommit'], receipt['workerSha'], lambda *_, **__: sandbox)
            self.assertEqual(sandbox.calls[-1], ('kill',))
            self.assertEqual(sum(call[0] == 'run' for call in sandbox.calls), 1)

    def test_model_probe_timeout_records_only_safe_counts_and_preserves_the_failure(self):
        class TimeoutException(Exception): pass
        for stage in ('ready_check', 'receipt_read'):
            with self.subTest(stage=stage):
                failure = TimeoutException('private transport detail')
                cause = OSError('private connection detail')
                receipt = model_receipt('codex')
                class Probe(ModelSandbox):
                    def run(self, command, **options):
                        result = super().run(command, **options)
                        if stage == 'ready_check': raise failure from cause
                        return result
                    def read(self, path, **options):
                        if path.endswith('preloaded-models.json'):
                            self.calls.append(('read', path, options))
                            raise failure from cause
                        return super().read(path, **options)
                sandbox = Probe(receipt)
                def factory(*args, **options):
                    sandbox.calls.append(('create', args, options))
                    return sandbox
                log = io.StringIO()
                with patch.object(bt.time, 'monotonic', side_effect=[100, 145.25]), patch.object(bt.sys, 'stderr', log):
                    with self.assertRaises(TimeoutException) as raised:
                        bt.probe_models('private-template', 'codex', 'private-key', receipt['sourceCommit'], receipt['workerSha'], factory)
                self.assertIs(raised.exception, failure)
                self.assertIs(raised.exception.__cause__, cause)
                expected_calls = ['create', 'run', 'kill'] if stage == 'ready_check' else ['create', 'run', 'read', 'read', 'read', 'kill']
                self.assertEqual([call[0] for call in sandbox.calls], expected_calls)
                self.assertEqual(sandbox.calls[0][2]['timeout'], 60)
                self.assertEqual(sandbox.calls[1][2]['timeout'], 45)
                self.assertNotIn('--probe-models', sandbox.calls[1][1])
                self.assertNotIn('request_timeout', sandbox.calls[1][2])
                self.assertTrue(all(call[2]['request_timeout'] == 30 for call in sandbox.calls if call[0] == 'read'))
                self.assertEqual(json.loads(log.getvalue()), {
                    'event': 'mikka_model_probe_failed', 'kind': 'codex', 'stage': stage, 'error': 'timeout',
                    'bytes': {'workerIdentity': None if stage == 'ready_check' else len(receipt['workerSha'] + '\n'),
                              'manifest': None if stage == 'ready_check' else len(json.dumps(receipt['manifest']).encode('utf-8')),
                              'receipt': None},
                    'elapsedMs': 45250, 'receiptJsonReceived': False,
                })
                self.assertNotIn('private', log.getvalue())

    def test_model_probe_receipt_errors_record_only_the_completed_reads(self):
        receipt = model_receipt('claude')
        invalid = {**receipt, 'credential': 'private-凭证'}
        cases = [
            (None, RuntimeError('private read error'), 'receipt_read', 'read_failed', False),
            ('{"private-凭证":', None, 'receipt_parse', 'invalid_json', False),
            (json.dumps(invalid, ensure_ascii=False), None, 'receipt_validate', 'identity_invalid', True),
            (json.dumps(receipt), RuntimeError('private validation error'), 'receipt_validate', 'unexpected', True),
        ]
        for raw, failure, stage, category, parsed in cases:
            with self.subTest(stage=stage, category=category):
                class Probe(ModelSandbox):
                    def read(self, path, **options):
                        if path.endswith('preloaded-models.json'):
                            self.calls.append(('read', path, options))
                            if raw is None: raise failure
                            return raw
                        return super().read(path, **options)
                sandbox = Probe(receipt)
                log = io.StringIO()
                validator = bt.validate_model_receipt
                with patch.object(bt.time, 'monotonic', side_effect=[10, 11]), patch.object(bt.sys, 'stderr', log), \
                        patch.object(bt, 'validate_model_receipt', side_effect=failure if category == 'unexpected' else validator):
                    with self.assertRaises((RuntimeError, json.JSONDecodeError)) as raised:
                        bt.probe_models('private-template', 'claude', 'private-key', receipt['sourceCommit'], receipt['workerSha'], lambda *_, **__: sandbox)
                if failure is not None: self.assertIs(raised.exception, failure)
                self.assertEqual([call[0] for call in sandbox.calls], ['run', 'read', 'read', 'read', 'kill'])
                self.assertEqual(json.loads(log.getvalue()), {
                    'event': 'mikka_model_probe_failed', 'kind': 'claude', 'stage': stage, 'error': category,
                    'bytes': {'workerIdentity': len(receipt['workerSha'] + '\n'),
                              'manifest': len(json.dumps(receipt['manifest']).encode('utf-8')),
                              'receipt': None if raw is None else len(raw.encode('utf-8'))},
                    'elapsedMs': 1000, 'receiptJsonReceived': parsed,
                })
                self.assertNotIn('private', log.getvalue())
                self.assertNotIn('凭证', log.getvalue())

    def test_model_probe_cleanup_and_logging_failures_do_not_mask_the_original_error(self):
        for log_fails in (False, True):
            with self.subTest(log_fails=log_fails):
                failure = TimeoutError('private receipt read failure')
                cause = OSError('private transport cause')
                receipt = model_receipt('codex')
                class Probe(ModelSandbox):
                    def read(self, path, **options):
                        if path.endswith('preloaded-models.json'):
                            self.calls.append(('read', path, options))
                            raise failure from cause
                        return super().read(path, **options)
                    def kill(self):
                        self.calls.append(('kill',))
                        raise RuntimeError('private cleanup failure')
                class Log(io.StringIO):
                    def write(self, message):
                        if log_fails:
                            raise OSError('private logging failure')
                        return super().write(message)
                log = Log()
                sandbox = Probe(receipt)
                with patch.object(bt.sys, 'stderr', log):
                    with self.assertRaises(TimeoutError) as raised:
                        bt.probe_models('private-template', 'codex', 'private-key', receipt['sourceCommit'], receipt['workerSha'], lambda *_, **__: sandbox)
                self.assertIs(raised.exception, failure)
                self.assertIs(raised.exception.__cause__, cause)
                self.assertEqual([call[0] for call in sandbox.calls], ['run', 'read', 'read', 'read', 'kill'])
                self.assertEqual(failure.__notes__, (['model_probe_diagnostic_failed'] if log_fails else []) + ['model_probe_cleanup_failed'])
                self.assertNotIn('private', log.getvalue())

    def test_model_probe_success_still_fails_if_its_sandbox_cannot_be_cleaned_up(self):
        failure = RuntimeError('private cleanup failure')
        receipt = model_receipt('codex')
        class Probe(ModelSandbox):
            def kill(self): raise failure
        log = io.StringIO()
        with patch.object(bt.sys, 'stderr', log):
            with self.assertRaises(RuntimeError) as raised:
                bt.probe_models('private-template', 'codex', 'private-key', receipt['sourceCommit'], receipt['workerSha'], lambda *_, **__: Probe(receipt))
        self.assertIs(raised.exception, failure)
        self.assertEqual(log.getvalue(), '')

    def test_standalone_instance_probe_does_not_start_cli_after_verification_failure(self):
        with tempfile.TemporaryDirectory() as name:
            directory = Path(name)
            fixture_path = Path(__file__).with_name('official-files.test.py')
            fixture_spec = importlib.util.spec_from_file_location('cli_verification_fixture', fixture_path)
            fixture = importlib.util.module_from_spec(fixture_spec)
            fixture_spec.loader.exec_module(fixture)
            private, manifest, _, added = fixture.CliVerification().inventory(directory)
            manifest_bytes, original_byte = manifest.read_bytes(), added.read_bytes()[:1]
            guard, probe, started = directory / 'guard.py', directory / 'probe.sh', directory / 'probe-started'
            # Exercise the real CLI and hashing. Only root metadata is modelled
            # so the same filesystem/command test works on unprivileged CI.
            guard.write_text(f'''import importlib.util
from pathlib import Path
spec = importlib.util.spec_from_file_location('cli_verification_fixture', {str(fixture_path)!r})
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)
fixture.files.PRIVATE = Path({str(private)!r})
with fixture.root_file_metadata():
    fixture.files.main()
''')
            probe.write_text(f'#!/bin/sh\nprintf started > {shlex.quote(str(started))}\nprintf "[]\\n"\n')
            command = bt.MODEL_PROBE_COMMAND.format(kind='desktop').replace(
                'python3 /opt/mikka/worker/scripts/e2b/official-files.py', f'{shlex.quote(sys.executable)} {shlex.quote(str(guard))}').replace(
                '/opt/mikka/worker/.mikka-original-cli.json', shlex.quote(str(manifest))).replace(
                '/opt/mikka/runtime/node/bin/node', f'sh {shlex.quote(str(probe))}')
            with added.open('r+b') as handle: handle.write(b'!')
            result = subprocess.run(['bash', '-c', command], capture_output=True, text=True, timeout=5)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('runtime_cli_changed', result.stderr)
            self.assertFalse(started.exists())
            self.assertEqual(manifest.read_bytes(), manifest_bytes)
            with added.open('r+b') as handle: handle.write(original_byte)
            result = subprocess.run(['bash', '-c', command], capture_output=True, text=True, timeout=5)
            self.assertEqual(result.returncode, 0)
            self.assertTrue(started.exists())
            self.assertEqual(json.loads(result.stdout), [])
            receipt = json.loads(result.stderr.removeprefix('mikka-cli-verification '))
            self.assertTrue(all(row['matched'] is True for row in receipt['files']))

    def test_failed_or_timed_out_receipt_ready_check_still_kills_its_sandbox(self):
        for failure in (False, True):
            calls = []
            class Probe:
                def __init__(self): self.commands = self
                def run(self, command, **options):
                    calls.append((command, options))
                    if failure: raise TimeoutError('fixture command deadline')
                    return SimpleNamespace(exit_code=1, stdout='')
                def kill(self): calls.append('killed')
            receipt = model_receipt()
            with patch.object(bt.sys, 'stderr', io.StringIO()), self.assertRaises(TimeoutError if failure else RuntimeError):
                bt.probe_models('tpl1', 'desktop', 'fixture-key', receipt['sourceCommit'], receipt['workerSha'], lambda *_, **__: Probe())
            self.assertEqual(len(calls), 2)
            self.assertEqual(calls[0][1], {'user': 'user', 'timeout': 45})
            self.assertNotIn('node ', calls[0][0])
            self.assertNotIn('cli-verify', calls[0][0])
            self.assertEqual(calls[-1], 'killed')

    def test_official_instance_validation_uses_the_same_standalone_probe(self):
        module_spec = importlib.util.spec_from_file_location('validate_official', Path(__file__).with_name('validate-official-instances.py'))
        validator = importlib.util.module_from_spec(module_spec)
        module_spec.loader.exec_module(validator)
        calls, killed = [], []
        class Probe:
            def __init__(self, kind):
                self.kind, self.sandbox_id, self.commands = kind, 'fixture-instance', self
            def run(self, command, **options):
                calls.append((command, options))
                harnesses = ['claude_code', 'codex'] if self.kind == 'desktop' else ['claude_code' if self.kind == 'claude' else 'codex']
                data = [{'harness': harness, 'installed': True, 'models': ['fixture-model']} for harness in harnesses]
                return SimpleNamespace(exit_code=0, stdout=json.dumps(data if 'cloud-model-probe.js' in command else {'entries': 1, 'sha256': 'f' * 64}))
            def kill(self): killed.append(self.kind)
        sdk = SimpleNamespace(Sandbox=SimpleNamespace(create=lambda kind, **_: Probe(kind)))
        with patch.dict('sys.modules', {'e2b': sdk}), patch.dict(validator.os.environ, {'E2B_API_KEY': 'fixture-key'}), \
                patch.object(validator.digest, 'commit', return_value='a' * 40), \
                patch.object(validator.digest, 'worker_hash', return_value='b' * 40), \
                patch.object(validator.subprocess, 'check_output', return_value='# fixture bootstrap'):
            validator.validate()
        probes = [(command, options) for command, options in calls if 'cloud-model-probe.js' in command]
        self.assertEqual(len(probes), 3)
        for kind, (command, options) in zip(['desktop', 'claude', 'codex'], probes):
            self.assertEqual(command, bt.MODEL_PROBE_COMMAND.format(kind=kind))
            self.assertNotIn('cloud-worker.js', command)
            self.assertEqual(options, {'user': 'user', 'timeout': 100})
        self.assertEqual(killed, ['desktop', 'claude', 'codex'])

    def test_capability_manifest_matches_template_kinds_and_task_environment(self):
        manifest = json.loads((bt.ROOT / 'scripts/e2b/template-capabilities.json').read_text())
        self.assertEqual(set(manifest), set(bt.KINDS))
        self.assertEqual(manifest, {'desktop': ['claude_code', 'codex'], 'claude': ['claude_code'], 'codex': ['codex']})
        runtime = (bt.ROOT / 'lib/secrets/e2b-runtime.ts').read_text()
        for harness, variable in [('claude_code', 'E2B_CLAUDE_TEMPLATE'), ('codex', 'E2B_CODEX_TEMPLATE')]:
            self.assertIn(harness, runtime)
            self.assertIn(variable, runtime)

    def fake_build(self, kind):
        called = {'commands': [], 'copies': [], 'users': []}
        class Recipe:
            def from_template(self, name):
                called['base_template'] = name
                return self
            def copy(self, source, destination):
                called['copies'].append((source, destination))
                return self
            def set_workdir(self, _): return self
            def run_cmd(self, command, user=None, **__):
                called['commands'].append(command)
                called['users'].append((command, user))
                return self
            def set_user(self, _): return self
            def set_start_cmd(self, start, ready):
                self.start, self.ready = start, ready
                return self
        def build_recipe(recipe, **options):
            called.update(options)
            called['start'], called['ready'] = recipe.start, recipe.ready
            return SimpleNamespace(template_id='tpl1', build_id='b1')
        def context(directory, _):
            (directory / 'source-sha').write_text('b' * 40)
            return 'a' * 40
        class Template:
            def __new__(cls, **_): return Recipe()
            build = staticmethod(build_recipe)
        with patch.dict('sys.modules', {'e2b': SimpleNamespace(Template=Template)}), patch.object(bt, 'source_context', side_effect=context), patch.object(bt, 'assert_new_template'):
            sha, result = bt.build(f'mikka-test-{kind}', api_key='fixture-key', kind=kind)
        self.assertEqual(sha, 'a' * 40)
        self.assertEqual(result.template_id, 'tpl1')
        return called

    def test_build_is_additive_and_original_file_gate_surrounds_installation(self):
        for kind in bt.KINDS:
            called = self.fake_build(kind)
            self.assertEqual(called['base_template'], kind)
            self.assertEqual(called['name'], f'mikka-test-{kind}')
            self.assertTrue(all(destination.startswith('/opt/mikka/') for _, destination in called['copies']))
            commands = called['commands']
            capture = next(i for i, command in enumerate(commands) if 'official-files.py capture' in command)
            install = next(i for i, command in enumerate(commands) if 'bash /opt/mikka/instance-bootstrap.sh' in command)
            verify = next(i for i, command in enumerate(commands) if 'official-files.py verify' in command)
            self.assertLess(capture, install)
            self.assertLess(install, verify)
            self.assertLess(commands.index(bt.NPM_RUNTIME_CHECK), verify)
            self.assertNotIn('--e2b-finalization', commands[verify])
            self.assertIn(f'--e2b-finalization {kind}', called['ready'])
            self.assertIn(' '.join(['a' * 40, 'b' * 40, kind, 'prebuild']), commands[install])
            self.assertFalse(any('apt-get' in command or 'ln -sf' in command or 'systemctl' in command for command in commands))
            self.assertEqual(called['start'], 'bash /opt/mikka/start-prebuilt.sh')
            self.assertIn('kill -0 "$mikka_preloaded_pid"', called['ready'])
            self.assertIn("grep -Fxq -- '--wait-bootstrap'", called['ready'])
            self.assertIn('test ! -e /home/user/.mikka/bootstrap.json', called['ready'])
            self.assertIn('test ! -e /home/user/.mikka/worker/device.json', called['ready'])
            self.assertIn('guard.py ready "$mikka_preloaded_pid" > /opt/mikka/ingress-ready.json', called['ready'])
            if kind == 'desktop': self.assertIn('test ! -e /run/mikka-viewer/key', called['ready'])
            self.assertIn((bt.NPM_RUNTIME_CHECK, 'user'), called['users'])

    def test_template_start_preloads_only_anonymous_private_runtime(self):
        text = (bt.ROOT / 'scripts/e2b/start-prebuilt.sh').read_text()
        self.assertIn('--wait-bootstrap', text)
        self.assertNotIn('env -i', text)
        self.assertIn('/opt/mikka/runtime/node/bin/node', text)
        guard = text.index('guard.py prepare')
        control = text.index('python3 /opt/mikka/worker/packages/daemon/scripts/workspace-control-install.py')
        self.assertLess(guard, control)
        self.assertLess(control, text.index('python3 /opt/mikka/computer/viewer-gateway.py'))
        self.assertLess(control, text.index('exec runuser'))
        self.assertLess(guard, text.index('python3 /opt/mikka/computer/viewer-gateway.py'))
        self.assertLess(guard, text.index('exec runuser'))
        self.assertNotIn('rm ', text)
        self.assertNotIn('sleep ', text)
        self.assertNotIn('systemctl', text)

    def test_startup_reports_the_reached_phase_and_preserves_real_shell_exit(self):
        startup = (bt.ROOT / 'scripts/e2b/start-prebuilt.sh').read_text()
        for failure, code in ((None, 0), ('entry', 1), ('guard_prepare', 17), ('control_install', 23)):
            with self.subTest(failure=failure), tempfile.TemporaryDirectory(prefix='mikka-start-stage-') as temp:
                root = Path(temp)
                runtime, home = root / 'opt', root / 'home/.mikka'
                guard = runtime / 'runtime/ingress-v1/guard.py'
                control = runtime / 'worker/packages/daemon/scripts/workspace-control-install.py'
                node = runtime / 'runtime/node/bin/node'
                for path in (guard, control, node):
                    path.parent.mkdir(parents=True, exist_ok=True)
                home.mkdir(parents=True)
                if failure == 'entry':
                    (home / 'bootstrap.json').write_text('{}')
                guard.write_text('import sys\nsys.exit(' + str(code if failure == 'guard_prepare' else 0) + ')\n')
                control.write_text('import sys\nsys.exit(' + str(code if failure == 'control_install' else 0) + ')\n')
                node.write_text('#!/bin/sh\nexit 0\n'); node.chmod(0o700)
                command = startup.replace('/opt/mikka', str(runtime)).replace('/home/user/.mikka', str(home))
                command = command.replace('/run/mikka-viewer', str(root / 'viewer')).replace('exec runuser -u user -- env', 'exec env')
                result = subprocess.run(['bash', '-c', command], capture_output=True, text=True, timeout=5,
                                        env={**os.environ, 'MIKKA_TEST_PRIVATE': 'synthetic-private-stage-value'})
                self.assertEqual(result.returncode, code, result.stderr)
                reached = [line.removeprefix('mikka-prebuilt-start ') for line in result.stdout.splitlines()]
                self.assertTrue(reached and reached[0] == 'entry')
                self.assertTrue(all(phase in bt.PREBUILT_START_PHASES for phase in reached))
                self.assertEqual(reached[-1], failure or 'worker_exec')
                if failure:
                    self.assertEqual(result.stderr, f'mikka-prebuilt-start-failed {failure} {code}\n')
                    self.assertNotIn('worker_exec', reached)
                else:
                    self.assertEqual(result.stderr, '')
                    self.assertLess(reached.index('guard_prepare'), reached.index('guard_prepared'))
                    self.assertLess(reached.index('guard_prepared'), reached.index('control_install'))
                    self.assertLess(reached.index('control_installed'), reached.index('worker_exec'))
                self.assertNotIn('synthetic-private-stage-value', result.stdout + result.stderr)

    def test_fence_check_runs_the_daemon_check_inline_independent_of_the_worker(self):
        command = bt.fence_check_command()
        self.assertNotIn('/opt/mikka/worker', command)
        encoded = re.search(r'b64decode\(\\?"([A-Za-z0-9+/=]+)\\?"\)', command).group(1)
        self.assertEqual(base64.b64decode(encoded), bt.FENCE_CHECK.read_bytes())

    def test_ready_diagnostics_preserve_each_failed_predicate_and_short_circuit(self):
        cases = [(kind, None, 0) for kind in bt.KINDS]
        cases += [('claude', phase, code) for phase, code in (
            ('pid_file', 1), ('pid_read', 1), ('pid_alive', 1), ('worker_waiting', 1),
            ('ingress_ready', 17), ('control_fence', 23), ('bootstrap_absent', 1), ('device_absent', 1), ('official_files', 31))]
        cases += [('desktop', 'viewer_key_absent', 1), ('desktop', 'viewer_unauthorized', 1)]
        for kind, failure, code in cases:
            with self.subTest(kind=kind, failure=failure), tempfile.TemporaryDirectory(prefix='mikka-ready-stage-') as temp:
                root = Path(temp)
                runtime, home, viewer = root / 'opt', root / 'home/.mikka', root / 'viewer'
                guard, official = runtime / 'runtime/ingress-v1/guard.py', runtime / 'official-files.py'
                guard.parent.mkdir(parents=True); (home / 'worker').mkdir(parents=True); viewer.mkdir()
                if failure != 'pid_file':
                    pid = '2147483647' if failure == 'pid_alive' else str(os.getpid())
                    (home / 'preloaded.pid').write_text(pid + ('' if failure == 'pid_read' else '\n'))
                cmdline = root / 'cmdline'
                cmdline.write_bytes(b'worker\0' + (b'other' if failure == 'worker_waiting' else b'--wait-bootstrap') + b'\0')
                guard.write_text('import sys\nassert sys.argv[1] == "ready"\nsys.exit(' + str(code if failure == 'ingress_ready' else 0) + ')\n')
                official.write_text('import sys\nassert sys.argv[-1] == ' + repr(kind) + '\nsys.exit(' + str(code if failure == 'official_files' else 0) + ')\n')
                if failure == 'bootstrap_absent': (home / 'bootstrap.json').write_text('{}')
                if failure == 'device_absent': (home / 'worker/device.json').write_text('{}')
                if failure == 'viewer_key_absent': (viewer / 'key').write_text('synthetic-viewer-key')
                binary = root / 'bin'; binary.mkdir()
                curl = binary / 'curl'
                curl.write_text('#!/bin/sh\nprintf ' + ('403' if failure == 'viewer_unauthorized' else '401') + '\n')
                curl.chmod(0o700)
                runuser = binary / 'runuser'
                runuser.write_text('#!/bin/sh\n[ "$1" = -u ] && [ "$2" = user ] && [ "$3" = -- ] && [ "$4" = python3 ] && [ "$5" = -I ] || exit 97\nexit '
                                   + str(code if failure == 'control_fence' else 0) + '\n')
                runuser.chmod(0o700)
                command = bt.prebuilt_ready_command(kind).replace('/opt/mikka', str(runtime))
                command = command.replace('/home/user/.mikka', str(home)).replace('/run/mikka-viewer', str(viewer))
                command = command.replace('"/proc/$mikka_preloaded_pid/cmdline"', shlex.quote(str(cmdline)))
                result = subprocess.run(['bash', '-c', command], capture_output=True, text=True, timeout=5,
                                        env={**os.environ, 'PATH': str(binary) + os.pathsep + os.environ['PATH']})
                self.assertEqual(result.returncode, code, result.stderr)
                diagnostic = [line for line in result.stderr.splitlines() if line.startswith('mikka-prebuilt-')]
                self.assertEqual(diagnostic, [] if failure is None else [f'mikka-prebuilt-ready-failed {failure} {code}'])
                self.assertEqual((runtime / 'official-files-ready.json').exists(), failure in (None, 'official_files'))
                self.assertNotIn('synthetic-viewer-key', result.stdout + result.stderr)

    def test_release_gate_rejects_missing_stale_and_non_subscription_receipts(self):
        proof = {'entries': 4, 'sha256': 'f' * 64}
        def conservation(kind):
            return {'before': proof.copy(), 'after': proof.copy(), 'finalization': {
                'kind': kind, 'policySha256': bt.official_files_guard().finalization_policy(kind)[1],
                'before': proof.copy(), 'after': proof.copy(), 'originalBefore': proof.copy(),
                'originalAfter': proof.copy(), 'providerChanges': []}}
        report = {'sourceCommit': 'a' * 40, 'workerSha': 'b' * 40, 'templates': {
            kind: {'templateId': 'tpl-' + kind, 'buildId': 'build-' + kind, 'baseTemplate': kind, 'preinstalled': True,
                   'conservation': conservation(kind)} for kind in bt.KINDS}}
        # Build-time checks only: no subscription run is needed to publish (E2B runs on the user's own key).
        self.assertIs(bt.verify_release_evidence(report), report)
        invalid = json.loads(json.dumps(report))
        invalid['templates']['desktop']['conservation']['after']['sha256'] = 'e' * 64
        with self.assertRaisesRegex(ValueError, 'release_conservation_invalid desktop'):
            bt.verify_release_evidence(invalid)

    def test_release_machine_sizes_require_quota_and_observed_hardware(self):
        self.assertEqual(bt.available_sizes('claude', 8), ['small', 'medium'])
        self.assertEqual(bt.available_sizes('codex', 16), ['small', 'medium', 'large'])
        self.assertEqual(bt.available_sizes('claude', 32), ['small', 'medium', 'large', 'ultra'])
        self.assertEqual(bt.available_sizes('desktop', 32), ['medium'])
        with self.assertRaisesRegex(ValueError, 'e2b_confirmed_memory_invalid'):
            bt.available_sizes('claude', 12)
        observed = {'sandboxID': 'sandbox', 'templateID': 'candidate', 'cpuCount': 1, 'memoryMB': 4096}

        def request(method, path, api_key):
            self.assertEqual((method, path, api_key), ('GET', '/sandboxes/sandbox', 'fixture'))
            return observed

        bt.verify_sandbox_hardware('candidate', 'sandbox', 'small', 'fixture', request)
        for field, mismatch in [('templateID', 'another'), ('cpuCount', True), ('memoryMB', 8192)]:
            original, observed[field] = observed[field], mismatch
            with self.assertRaisesRegex(ValueError, 'e2b_observed_hardware_mismatch'):
                bt.verify_sandbox_hardware('candidate', 'sandbox', 'small', 'fixture', request)
            observed[field] = original

    def test_publication_keeps_child_lifecycle_unknown_and_refuses_missing_or_overstated_observations(self):
        valid = mcp_timing('run-codex', 'codex')
        check = lambda value: bt.observed_mcp_business_evidence(value, valid['runIdHash'], 'codex')
        self.assertTrue(check(valid), 'a missing child close is retained; it is not an extra auth request')
        for field, changed in [('runIdHash', 'f' * 16), ('harness', 'claude_code'), ('generationCoverage', 'complete'),
                               ('allFirstPartyHttpComplete', True), ('remoteMcpServerCount', 1), ('remoteMcpServerCount', False),
                               ('childPathAuditVersion', 2), ('childLifecycleComplete', True), ('truncated', True),
                               ('rejectedEvents', 1), ('requests', []), ('observedChildren', 0)]:
            value = copy.deepcopy(valid)
            value[field] = changed
            self.assertFalse(check(value), field)
        self.assertFalse(check(None))
        for mutate in [lambda value: value.pop('remoteMcpServerCount'),
                       lambda value: value['children'][0].pop('closedAt'),
                       lambda value: value['children'][0].update(lastSequence=4),
                       lambda value: value['requests'][0].update(operation='permission_check'),
                       lambda value: value['requests'][0].update(sequence=2),
                       lambda value: value['requests'][0].update(status=503),
                       lambda value: value['requests'][0].update(status=None),
                       lambda value: value['requests'][0].pop('status'),
                       lambda value: value['requests'].append(copy.deepcopy(value['requests'][0]))]:
            value = copy.deepcopy(valid)
            mutate(value)
            self.assertFalse(check(value))
        pending = copy.deepcopy(valid)
        pending['observedComplete'] = False
        pending['children'][0].update(sent=2, lastSequence=4)
        pending['requests'].append({'child': 1, 'sequence': 2, 'operation': 'decision_record', 'startedAt': 1800,
                                    'endedAt': None, 'durationMs': None, 'status': None, 'outcome': 'pending'})
        self.assertTrue(check(pending), 'known pending business work cannot become a permission-only count')

    def test_publication_requires_observed_matching_claim_catalogue_for_zero_startup_http(self):
        value = mcp_timing('run-codex', 'codex')
        value.update(version=3, childPathAuditVersion=2, expectedCatalogueSha256='b' * 64, requests=[])
        value['children'][0].update(sent=0, completed=0, lastSequence=2,
                                   catalogue={'source': 'claim', 'sha256': 'b' * 64, 'readyAt': 1040})
        check = lambda row: bt.observed_mcp_business_evidence(row, value['runIdHash'], 'codex')
        self.assertTrue(check(value))
        for mutate in [lambda row: row.pop('expectedCatalogueSha256'),
                       lambda row: row.update(expectedCatalogueSha256=None),
                       lambda row: row.update(childPathAuditVersion=1),
                       lambda row: row['children'][0].pop('catalogue'),
                       lambda row: row['children'][0]['catalogue'].update(sha256='c' * 64),
                       lambda row: row['children'][0]['catalogue'].update(text='PRIVATE'),
                       lambda row: row['children'][0]['catalogue'].update(readyAt=1000),
                       lambda row: row['children'][0].update(catalogue=None, lastSequence=1)]:
            invalid = copy.deepcopy(value); mutate(invalid)
            self.assertFalse(check(invalid))
        conflict = copy.deepcopy(value)
        request = mcp_timing('run-codex', 'codex')['requests'][0]
        conflict['requests'] = [{**request, 'body': None}]
        conflict['children'][0].update(sent=1, completed=1, lastSequence=4)
        self.assertFalse(check(conflict))

    def test_publication_accepts_body_terminal_evidence_without_reinterpreting_legacy_headers(self):
        legacy = mcp_timing('run-codex', 'codex')
        check = lambda value: bt.observed_mcp_business_evidence(value, legacy['runIdHash'], 'codex')
        self.assertTrue(check(legacy))
        value = copy.deepcopy(legacy)
        value['version'] = 2
        request = value['requests'][0]
        request['body'] = {'endedAt': request['endedAt'] + 100, 'durationMs': request['durationMs'] + 100, 'outcome': 'read'}
        value['children'][0]['lastSequence'] += 1
        self.assertTrue(check(value))
        for mutate in [lambda row: row['requests'][0].pop('body'),
                       lambda row: row['requests'][0]['body'].update(outcome=['read']),
                       lambda row: row['requests'][0]['body'].update(endedAt=request['endedAt'] - 1),
                       lambda row: row['requests'][0]['body'].update(durationMs=request['durationMs'] - 1),
                       lambda row: row['requests'][0]['body'].update(durationMs=True),
                       lambda row: row['requests'][0]['body'].update(content='PRIVATE_BODY'),
                       lambda row: row['children'][0].update(lastSequence=3)]:
            invalid = copy.deepcopy(value)
            mutate(invalid)
            self.assertFalse(check(invalid))
        value['requests'][0]['body'] = None
        value['children'][0]['lastSequence'] -= 1
        self.assertTrue(check(value), 'no body observation remains unknown, not a second send or a zero duration')

    def test_patches_public_and_verifies_ready(self):
        opener, calls = fake({'public': True, 'buildStatus': 'ready', 'builds': [{'buildID': 'b1', 'status': 'ready'}]})
        self.assertEqual(bt.publish('tpl1', 'b1', 'k', opener), {'public': True, 'buildStatus': 'ready'})
        self.assertEqual(calls[0], ('PATCH', 'https://api.e2b.app/templates/tpl1', 'k', b'{"public": true}'))
        self.assertEqual(calls[1][:2], ('GET', 'https://api.e2b.app/templates/tpl1'))

    def test_refuses_private_template(self):
        opener, _ = fake({'public': False, 'buildStatus': 'ready', 'builds': [{'buildID': 'b1', 'status': 'ready'}]})
        with self.assertRaisesRegex(RuntimeError, 'not public'):
            bt.publish('tpl1', 'b1', 'k', opener)

    def test_refuses_build_that_is_not_ready(self):
        opener, _ = fake({'public': True, 'buildStatus': 'ready', 'builds': [{'buildID': 'b1', 'status': 'error'}]})
        with self.assertRaisesRegex(RuntimeError, 'not ready'):
            bt.publish('tpl1', 'b1', 'k', opener)

    def test_refuses_odd_template_id(self):
        with self.assertRaises(ValueError):
            bt.publish('../x', 'b1', 'k', fake({})[0])

    def test_recipe_comes_from_immutable_commit_not_the_worktree(self):
        import subprocess, tempfile
        with tempfile.TemporaryDirectory() as repo, tempfile.TemporaryDirectory() as context:
            root = Path(repo)
            git = lambda *args: subprocess.run(['git', '-c', 'user.email=t@t', '-c', 'user.name=t', *args], cwd=root, check=True, capture_output=True)
            git('init', '-q')
            paths = [*(f'scripts/e2b/{name}' for name in bt.BOOTSTRAP_FILES), bt.INSTANCE_BOOTSTRAP]
            for path in paths:
                file = root / path
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_text('committed recipe')
            git('add', '.'); git('commit', '-qm', 'immutable recipe')
            for path in paths: (root / path).write_text('uncommitted replacement')
            with patch.object(bt, 'ROOT', root):
                sha = bt.source_context(Path(context), 'HEAD')
                self.assertEqual(Path(context, 'source-sha').read_text(), bt.worker_hash(sha) + '\n')
                for name in (*bt.BOOTSTRAP_FILES, 'instance-bootstrap.sh'):
                    self.assertEqual(Path(context, name).read_text(), 'committed recipe')
            self.assertEqual({file.name for file in Path(context).iterdir()}, {*bt.BOOTSTRAP_FILES, 'instance-bootstrap.sh', 'source-sha'})

class WorkerHash(unittest.TestCase):
    def test_capture_tool_pins_and_installer_change_the_canonical_worker_identity(self):
        with tempfile.TemporaryDirectory() as temp:
            git = lambda *args: subprocess.run(['git', '-c', 'user.email=t@t', '-c', 'user.name=t', *args], cwd=temp, check=True, capture_output=True)
            root = Path(temp)
            helper = root / 'packages/daemon/src/agents/capture-video.mjs'
            installer = root / 'packages/daemon/scripts/install-capture-tools.mjs'
            helper.parent.mkdir(parents=True); installer.parent.mkdir(parents=True)
            helper.write_text('const binarySha256 = "first"')
            installer.write_text('verify compressed and binary hashes')
            git('init', '-q'); git('add', '.'); git('commit', '-qm', 'pinned tools')
            with patch.object(bt, 'ROOT', root):
                original = bt.worker_hash('HEAD')
                helper.write_text('const binarySha256 = "second"'); git('commit', '-qam', 'updated pin')
                changed_pin = bt.worker_hash('HEAD')
                self.assertNotEqual(original, changed_pin)
                installer.write_text('changed installer'); git('commit', '-qam', 'updated installer')
                self.assertNotEqual(changed_pin, bt.worker_hash('HEAD'))

    def test_changes_only_with_what_the_template_packages(self):
        import subprocess, tempfile
        with tempfile.TemporaryDirectory() as temp:
            git = lambda *args: subprocess.run(['git', '-c', 'user.email=t@t', '-c', 'user.name=t', *args], cwd=temp, check=True, capture_output=True)
            write = lambda path, text: (Path(temp, path).parent.mkdir(parents=True, exist_ok=True), Path(temp, path).write_text(text))
            git('init', '-q')
            for path in ('package.json', 'packages/daemon/a.ts', 'scripts/e2b/official-files.py', 'scripts/e2b/build-template.py',
                         'scripts/e2b/acceptance-bootstrap.mts', 'app/page.tsx'):
                write(path, 'one')
            git('add', '-A'); git('commit', '-qm', 'one')
            root, bt.ROOT = bt.ROOT, Path(temp)
            try:
                first = bt.worker_hash('HEAD')
                self.assertRegex(first, r'^[0-9a-f]{40}$')
                write('app/page.tsx', 'two'); git('commit', '-qam', 'app only')
                self.assertEqual(bt.worker_hash('HEAD'), first)
                write('packages/daemon/a.ts', 'two'); git('commit', '-qam', 'daemon')
                second = bt.worker_hash('HEAD')
                self.assertNotEqual(second, first)
                write('scripts/e2b/official-files.py', 'two'); git('commit', '-qam', 'recipe')
                recipe = bt.worker_hash('HEAD')
                self.assertNotEqual(recipe, second)
                write('scripts/e2b/viewer-gateway.py', 'guard'); git('add', '.'); git('commit', '-qm', 'viewer guard')
                self.assertNotEqual(bt.worker_hash('HEAD'), recipe)
                viewer = bt.worker_hash('HEAD')
                write('scripts/e2b/acceptance-bootstrap.mts', 'legacy candidate helper'); git('commit', '-qam', 'legacy candidate helper')
                legacy_helper = bt.worker_hash('HEAD')
                self.assertNotEqual(legacy_helper, viewer)
                Path(temp, 'scripts/e2b/acceptance-bootstrap.mts').unlink()
                write('packages/daemon/acceptance/acceptance-bootstrap.mts', 'candidate helper'); git('add', '-A'); git('commit', '-qm', 'move candidate helper')
                helper = bt.worker_hash('HEAD')
                self.assertNotEqual(helper, legacy_helper)
                write('packages/daemon/acceptance/acceptance-bootstrap.mts', 'changed candidate helper'); git('commit', '-qam', 'candidate helper change')
                self.assertNotEqual(bt.worker_hash('HEAD'), helper)
            finally:
                bt.ROOT = root

    def test_script_and_unrelated_lock_entries_do_not_change_the_hash(self):
        import subprocess, tempfile
        with tempfile.TemporaryDirectory() as temp:
            git = lambda *args: subprocess.run(['git', '-c', 'user.email=t@t', '-c', 'user.name=t', *args], cwd=temp, check=True, capture_output=True)
            write = lambda path, text: (Path(temp, path).parent.mkdir(parents=True, exist_ok=True), Path(temp, path).write_text(text))
            git('init', '-q')
            write('package.json', '{"packageManager":"pnpm@10.34.3","scripts":{"test":"one"},"dependencies":{"next":"1.0.0"}}')
            write('packages/daemon/package.json', '{"name":"@mikka/daemon","dependencies":{"zod":"1.0.0"}}')
            write('pnpm-lock.yaml', '''lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      next:
        specifier: 1.0.0
        version: 1.0.0

  packages/daemon:
    dependencies:
      zod:
        specifier: 1.0.0
        version: 1.0.0

packages:

  next@1.0.0:
    resolution: {integrity: web}

  zod@1.0.0:
    resolution: {integrity: daemon}

snapshots:

  next@1.0.0: {}

  zod@1.0.0: {}
''')
            write('packages/daemon/a.ts', 'one')
            git('add', '-A'); git('commit', '-qm', 'base')
            root, bt.ROOT = bt.ROOT, Path(temp)
            try:
                first = bt.worker_hash('HEAD')
                write('package.json', '{"packageManager":"pnpm@10.34.3","scripts":{"test":"two"},"dependencies":{"next":"1.0.0"}}')
                git('commit', '-qam', 'script only')
                self.assertEqual(bt.worker_hash('HEAD'), first)
                write('pnpm-lock.yaml', Path(temp, 'pnpm-lock.yaml').read_text().replace('integrity: web', 'integrity: web2'))
                git('commit', '-qam', 'web package only')
                self.assertEqual(bt.worker_hash('HEAD'), first, 'a web-only lockfile entry stays out of the worker hash')
                text = Path(temp, 'pnpm-lock.yaml').read_text().replace('integrity: daemon', 'integrity: daemon2')
                write('pnpm-lock.yaml', text)
                git('commit', '-qam', 'daemon package')
                self.assertNotEqual(bt.worker_hash('HEAD'), first)
            finally:
                bt.ROOT = root

    def test_real_lockfile_projects(self):
        digest = bt.worker_hash('HEAD')
        self.assertRegex(digest, r'^[0-9a-f]{40}$')

class WorkerImports(unittest.TestCase):
    def test_packaged_code_only_imports_what_the_template_ships(self):
        # The template holds WORKER_PATHS only: a relative import that leaves them works in the
        # repository and fails in the cloud worker (ERR_MODULE_NOT_FOUND), so no worker starts.
        import os, re
        spec = re.compile(r"""(?:from\s+|import\s*\(\s*|require\s*\(\s*|^\s*import\s+)['"](\.{1,2}/[^'"]+)['"]""", re.M)
        roots = [bt.ROOT / path for path in bt.WORKER_PATHS if (bt.ROOT / path).is_dir()]
        shipped = [os.path.realpath(bt.ROOT / path) for path in bt.WORKER_PATHS]
        escapes = []
        for root in roots:
            for directory, dirs, files in os.walk(root):
                dirs[:] = [d for d in dirs if d not in ('node_modules', 'dist', 'test', '__tests__')]
                for name in files:
                    if not re.search(r'\.(ts|tsx|mts|cts|js|mjs|cjs)$', name) or re.search(r'\.(test|spec)\.|\.node\.ts$', name):
                        continue
                    source = Path(directory, name)
                    for target in spec.findall(source.read_text(errors='ignore')):
                        resolved = os.path.realpath(os.path.join(directory, target))
                        if not any(resolved == top or resolved.startswith(top + os.sep) for top in shipped):
                            escapes.append(f'{source.relative_to(bt.ROOT)} -> {target}')
        self.assertEqual(escapes, [])


class OfficialSourceAcquisition(unittest.TestCase):
    def test_interrupted_git_fetch_can_retry_the_same_official_instance(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            private = root / 'private'
            fixture = root / 'origin'
            fixture.mkdir()
            scripts = fixture / 'scripts/e2b'
            scripts.mkdir(parents=True)
            recipe = Path(__file__).with_name('build-template.py')
            for source in (recipe, recipe.with_name('machine-sizes.json')):
                (scripts / source.name).write_bytes(source.read_bytes())
            # The source acquisition test ends at the first package download.
            # CLI inventory and package installation have separate fixtures.
            (scripts / 'official-files.py').write_text('pass\n')
            tools = root / 'bin'
            tools.mkdir()
            home = root / 'home'
            home.mkdir()
            git_binary = shutil.which('git')
            self.assertIsNotNone(git_binary)
            env = {'PATH': str(tools) + ':/usr/bin:/bin', 'HOME': str(home), 'GIT_CONFIG_NOSYSTEM': '1',
                   'GIT_ALLOW_PROTOCOL': 'file', 'FIXTURE_REPOSITORY': str(fixture), 'FIXTURE_DIR': str(root),
                   'FIXTURE_GIT': git_binary}
            def git(*args):
                return subprocess.check_output([git_binary, '-C', str(fixture), '-c', 'user.name=Fixture',
                                                '-c', 'user.email=fixture@example.invalid', *args], env=env, text=True).strip()
            git('init', '-q')
            git('add', '.')
            git('commit', '-qm', 'fixture')
            commit = git('rev-parse', 'HEAD')
            with patch.object(bt, 'ROOT', fixture):
                digest = bt.worker_hash(commit)

            (tools / 'curl').write_text('#!/bin/sh\nexit 23\n')
            (tools / 'curl').chmod(0o755)
            # Only the Git transport is intercepted. Normal retries do a real
            # checked-in local fetch, checkout and worker-digest validation.
            (tools / 'git').write_text("""#!/usr/bin/env python3
import os,pathlib,subprocess,sys
args=sys.argv[1:]
if 'fetch' in args:
    root=pathlib.Path(os.environ['FIXTURE_DIR'])
    (root/'entered').touch()
    mode=os.environ['FIXTURE_MODE']
    if mode=='slow':
        p=subprocess.run([sys.executable,'-c',
            'import pathlib,signal,sys,time; signal.signal(signal.SIGTERM,signal.SIG_IGN); d=pathlib.Path(sys.argv[1]); (d/"child").touch(); time.sleep(1); (d/"late").touch()', str(root)])
        sys.exit(p.returncode)
    if mode=='refused':sys.exit(19)
    args[args.index('origin')]=os.environ['FIXTURE_REPOSITORY']
    os.environ['GIT_TRACE2_EVENT']=str(root/'fetch-trace.jsonl')
os.execv(os.environ['FIXTURE_GIT'],['git',*args])
""")
            (tools / 'git').chmod(0o755)
            original = (Path(__file__).parents[2] / bt.INSTANCE_BOOTSTRAP).read_text()
            script = root / 'bootstrap.sh'
            script.write_text(original.replace('/opt/mikka', str(private))
                              .replace('timeout --signal=KILL 298s ', 'timeout --signal=KILL 0.35s ', 1))
            def run(mode, worker_digest=digest):
                return subprocess.run(['bash', str(script), commit, worker_digest, 'codex'],
                    env={**env, 'FIXTURE_MODE': mode}, capture_output=True, text=True, timeout=5)
            destination = private / 'releases' / commit
            stopped = run('slow')
            self.assertTrue((root / 'child').exists())
            self.assertEqual(stopped.returncode, 137, stopped.stderr)
            self.assertFalse((root / 'late').exists())
            self.assertFalse(destination.exists(), 'interruption cannot reserve the verified source path')
            (root / 'entered').unlink()
            refusal = run('refused')
            self.assertTrue((root / 'entered').exists(), 'retry must reach the same source transport')
            self.assertEqual(refusal.returncode, 19, refusal.stderr)
            self.assertFalse(destination.exists())
            wrong_digest = run('available', '0' * 40)
            self.assertEqual(wrong_digest.returncode, 3, wrong_digest.stderr)
            self.assertFalse(destination.exists(), 'an incorrect digest cannot reserve the release')

            acquired = run('available')
            self.assertEqual(acquired.returncode, 23, acquired.stderr)
            self.assertIn('mikka-bootstrap-phase source ', acquired.stdout)
            self.assertEqual(subprocess.check_output(
                [git_binary, '-C', str(destination / 'source'), 'rev-parse', 'HEAD'], env=env, text=True).strip(), commit)
            self.assertFalse((private / 'worker-source-sha').exists(), 'source acquisition is not instance readiness')
            self.assertEqual(run('available').returncode, 3, 'an existing canonical release is never overwritten')
            records = [json.loads(line) for line in (root / 'fetch-trace.jsonl').read_text().splitlines()]
            self.assertEqual(sum(row.get('event') == 'cmd_name' and row.get('name') == 'fetch' for row in records), 2)
            background = [row['argv'] for row in records if row.get('event') == 'child_start'
                          and {'maintenance', 'gc'}.intersection(row.get('argv', []))]
            self.assertEqual(background, [], 'the bounded fetch must not launch optional background Git maintenance')


class FreshConservationTransport(unittest.TestCase):
    @staticmethod
    def finalization(kind='claude'):
        digest = {'entries': 5, 'sha256': 'f' * 64}
        final = {'kind': kind, 'policySha256': bt.official_files_guard().finalization_policy(kind)[1],
                 'before': digest, 'after': digest, 'originalBefore': digest, 'originalAfter': digest,
                 'providerChanges': []}
        return digest, final

    def invoke(self, result, *, fresh_read=None, raised=None, kill_error=None, on_diagnostic=None):
        digest, final = self.finalization()
        calls = []
        class Probe:
            def __init__(self): self.files = self.commands = self
            def read(self, path, **options):
                calls.append(('read', path, options))
                if path == '/opt/mikka/official-files-conservation.json':
                    return json.dumps({'before': digest, 'after': digest})
                if path == '/opt/mikka/official-files-ready.json': return json.dumps(final)
                if path == '/opt/mikka/fresh-conservation.json' and fresh_read is not None: return fresh_read
                raise AssertionError('successful fresh command must not need another file transfer')
            def run(self, command, **options):
                calls.append(('run', command, options))
                if raised is not None: raise raised
                return result
            def kill(self):
                calls.append(('kill',))
                if kill_error is not None: raise kill_error
        factory_options = []
        def factory(*_args, **options):
            factory_options.append(options)
            return Probe()
        try:
            value = bt.probe_conservation('candidate', 'fixture-key', 'claude', factory,
                                          on_diagnostic=on_diagnostic)
            return value, calls, factory_options
        except BaseException as error:
            error.test_calls = calls
            error.test_factory_options = factory_options
            raise

    def test_completed_fresh_rpc_returns_the_receipt_without_a_second_file_transfer(self):
        _, final = self.finalization()
        with redirect_stderr(io.StringIO()):
            value, calls, options = self.invoke(SimpleNamespace(exit_code=0, stdout=json.dumps(final) + '\n'))
        self.assertEqual(value['finalization'], final)
        self.assertEqual(value['preloadFinalization'], final)
        self.assertEqual([row[0] for row in calls], ['read', 'read', 'run', 'kill'])
        self.assertEqual(calls[2][2], {'user': 'root', 'timeout': 300, 'request_timeout': 310})
        self.assertEqual(options[0]['timeout'], 600)
        self.assertEqual([row[2] for row in calls[:2]], [{'user': 'root', 'request_timeout': 30}] * 2)

    def test_invalid_or_oversized_stdout_never_falls_back_to_an_existing_receipt(self):
        _, final = self.finalization()
        private = 'DO-NOT-LOG-STDOUT-OR-URL-https://fixture.invalid/private'
        payloads = [None, b'{}', '', ' \n', '{', '[]', 'null', '{}{}', '\ud800',
                    json.dumps(final) + '\n' + private, json.dumps({'private': private}),
                    'x' * (1024 * 1024 + 1), '界' * (1024 * 1024 // 3 + 1)]
        for payload in payloads:
            with self.subTest(type=type(payload).__name__, characters=len(payload) if payload is not None else None):
                output, diagnostics = io.StringIO(), []
                with redirect_stderr(output), self.assertRaisesRegex(ValueError, '^official_conservation_invalid$') as raised:
                    self.invoke(SimpleNamespace(exit_code=0, stdout=payload), fresh_read=json.dumps(final),
                                on_diagnostic=diagnostics.append)
                self.assertEqual([row[0] for row in raised.exception.test_calls], ['read', 'read', 'run', 'kill'])
                self.assertEqual(diagnostics, [{'kind': 'claude', 'stage': 'fresh_receipt', 'code': 'official_conservation_invalid'}]
                                 if payload not in ['[]', 'null', json.dumps({'private': private})] else
                                 [{'kind': 'claude', 'stage': 'fresh_validation', 'code': 'official_conservation_invalid'}])
                if diagnostics[0]['stage'] == 'fresh_receipt':
                    self.assertIsInstance(raised.exception.__cause__, (ValueError, TypeError, UnicodeError, RecursionError))
                    if isinstance(raised.exception.__cause__, json.JSONDecodeError):
                        self.assertEqual(raised.exception.__cause__.doc, payload)
                self.assertNotIn(private, output.getvalue())

    def test_stdout_proof_is_still_bound_to_preload_baseline_template_and_policy(self):
        _, valid = self.finalization()
        invalid = []
        for key, value in [('kind', 'codex'), ('policySha256', '0' * 64),
                           ('originalBefore', {'entries': 5, 'sha256': 'a' * 64}),
                           ('after', {'entries': 5, 'sha256': 'e' * 64}),
                           ('providerChanges', [{'path': '/unregistered-fixture', 'kind': 'file',
                                                 'before': {'mode': 420}, 'after': {'mode': 511}}])]:
            invalid.append({**valid, key: value})
        for final in invalid:
            diagnostics = []
            with self.subTest(fields=final), redirect_stderr(io.StringIO()), self.assertRaisesRegex(ValueError, '^official_conservation_invalid$') as raised:
                self.invoke(SimpleNamespace(exit_code=0, stdout=json.dumps(final)), fresh_read=json.dumps(valid),
                            on_diagnostic=diagnostics.append)
            self.assertEqual(diagnostics, [{'kind': 'claude', 'stage': 'fresh_validation', 'code': 'official_conservation_invalid'}])
            self.assertEqual([row[0] for row in raised.exception.test_calls], ['read', 'read', 'run', 'kill'])

    def test_failed_fresh_command_keeps_failure_and_cleanup_even_with_valid_stdout(self):
        _, final = self.finalization()
        failure = RuntimeError('DO-NOT-LOG-COMMAND-CAUSE')
        failure.exit_code = 23
        failure.stdout = json.dumps(final)
        failure.stderr = 'mikka-conservation-check-failed official_files 23\n'
        for exception in (None, failure):
            diagnostics, output = [], io.StringIO()
            with self.subTest(sdk_error=exception is not None), redirect_stderr(output), self.assertRaises(RuntimeError) as raised:
                self.invoke(SimpleNamespace(exit_code=23, stdout=json.dumps(final)), raised=exception,
                            fresh_read=json.dumps(final), on_diagnostic=diagnostics.append)
            if exception is not None:
                self.assertIs(raised.exception, failure)
                self.assertEqual(diagnostics, [{'kind': 'claude', 'stage': 'fresh_scan', 'code': 'conservation_failed',
                                               'exitCode': 23, 'check': 'official_files'}])
            else:
                self.assertEqual(str(raised.exception), 'official_conservation_missing')
            self.assertEqual([row[0] for row in raised.exception.test_calls], ['read', 'read', 'run', 'kill'])
            self.assertNotIn('DO-NOT-LOG-COMMAND-CAUSE', output.getvalue())

    def test_cleanup_failure_keeps_the_primary_failure_and_never_turns_success_into_pass(self):
        _, final = self.finalization()
        failure = RuntimeError('DO-NOT-LOG-PRIMARY-CAUSE')
        failure.exit_code = 23
        failure.stderr = 'mikka-conservation-check-failed official_files 23\n'
        failure.__cause__ = ValueError('DO-NOT-LOG-ORIGINAL-CAUSE')
        cleanup_error = RuntimeError('DO-NOT-LOG-CLEANUP-CAUSE')
        output, diagnostics = io.StringIO(), []
        with redirect_stderr(output), self.assertRaises(RuntimeError) as raised:
            self.invoke(SimpleNamespace(exit_code=0, stdout=json.dumps(final)), raised=failure,
                        kill_error=cleanup_error, on_diagnostic=diagnostics.append)
        self.assertIs(raised.exception, failure)
        self.assertEqual(str(raised.exception.__cause__), 'DO-NOT-LOG-ORIGINAL-CAUSE')
        self.assertEqual(raised.exception.__notes__, ['conservation_probe_cleanup_failed'])
        self.assertEqual(raised.exception.test_calls[-1], ('kill',))
        self.assertEqual(diagnostics, [{'kind': 'claude', 'stage': 'fresh_scan', 'code': 'conservation_failed',
                                       'exitCode': 23, 'check': 'official_files'}])
        for marker in ['DO-NOT-LOG-PRIMARY-CAUSE', 'DO-NOT-LOG-ORIGINAL-CAUSE', 'DO-NOT-LOG-CLEANUP-CAUSE']:
            self.assertNotIn(marker, output.getvalue())
        output = io.StringIO()
        with redirect_stderr(output), self.assertRaises(RuntimeError) as raised:
            self.invoke(SimpleNamespace(exit_code=0, stdout=json.dumps(final)), kill_error=cleanup_error,
                        fresh_read=json.dumps(final))
        self.assertIs(raised.exception, cleanup_error)
        self.assertEqual(raised.exception.test_calls[-1], ('kill',))
        self.assertNotIn('DO-NOT-LOG-CLEANUP-CAUSE', output.getvalue())

    def test_real_verifier_stdout_matches_closed_receipt_and_cannot_reuse_an_old_file(self):
        guard = bt.official_files_guard()
        with tempfile.TemporaryDirectory() as name:
            directory = Path(name)
            protected, manifest_path, receipt_path = [directory / value for value in ('protected', 'manifest.json', 'fresh.json')]
            protected.write_text('fixture content\n')
            manifest = {'version': 1, 'entries': [guard.entry(protected)]}
            manifest_path.write_text(json.dumps(manifest))
            checks = tuple((phase, 'test -f ' + shlex.quote(str(protected))) for phase, _ in bt.ANONYMOUS_WORKER_CHECKS)
            with patch.object(bt, 'ANONYMOUS_WORKER_CHECKS', checks):
                command = bt.fresh_conservation_command('claude')
            for old, replacement in [('/opt/mikka/official-files.py', Path(__file__).with_name('official-files.py')),
                                     ('/opt/mikka/official-files-before.json', manifest_path),
                                     ('/opt/mikka/fresh-conservation.json', receipt_path)]:
                command = command.replace(old, shlex.quote(str(replacement)))
            result = subprocess.run(['bash', '-c', command], capture_output=True, timeout=5)
            self.assertEqual(result.returncode, 0, result.stderr)
            receipt = receipt_path.read_bytes()
            self.assertEqual(result.stdout, receipt)
            digest = guard.receipt(manifest['entries'])
            guard.validate_receipt({'before': digest, 'after': digest, 'finalization': json.loads(result.stdout)}, 'claude')
            repeated = subprocess.run(['bash', '-c', command], capture_output=True, timeout=5)
            self.assertNotEqual(repeated.returncode, 0)
            self.assertEqual(repeated.stdout, b'')
            self.assertEqual(receipt_path.read_bytes(), receipt)
            self.assertIn(b'mikka-conservation-check-failed official_files 1\n', repeated.stderr)
            receipt_path.unlink()
            protected.write_text('changed protected fixture\n')
            rejected = subprocess.run(['bash', '-c', command], capture_output=True, timeout=5)
            self.assertNotEqual(rejected.returncode, 0)
            self.assertEqual(rejected.stdout, b'')
            self.assertFalse(receipt_path.exists())
            self.assertIn(b'official_files_changed', rejected.stderr)


if __name__ == '__main__':
    unittest.main()

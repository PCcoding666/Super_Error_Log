"""迁移预检（#313）离线回归：全部合成数据，mock 掉 gh/git/HTTP，不触网、不读令牌。

覆盖：无变化、仅账号库变化、业务库增删改、历史积压（reviewKey 复用）、版本不可确定、
畸形清单、不可用基准、不安全归档、源范围未知，以及与服务器 check_migrations 的口径一致性。
"""
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile
import types
import unittest
import zipfile
from unittest.mock import patch

REPO = Path(__file__).resolve().parents[2]
SOURCE = REPO / 'scripts/ci-migration-preflight.py'
spec = importlib.util.spec_from_file_location('migration_preflight', str(SOURCE))
preflight = importlib.util.module_from_spec(spec)
spec.loader.exec_module(preflight)

SERVER = REPO / 'deploy/ci/sel-ci-deploy.py'
server_spec = importlib.util.spec_from_file_location('deploy_for_parity', str(SERVER))
server = importlib.util.module_from_spec(server_spec)
server_spec.loader.exec_module(server)

COMMIT = 'a' * 40
RUN = '123-1'
REPO_NAME = 'PCcoding666/Super_Error_Log'
IDENTITY = {'commit': COMMIT, 'run': RUN}


def make_dist(root, db_files=None, registry='registry-v1'):
    """合成构建产物：dist/db 若干文件 + dist/studentHost/registry.js。"""
    dist = root / 'dist'
    (dist / 'studentHost').mkdir(parents=True)
    if registry is not None:
        (dist / 'studentHost/registry.js').write_text(registry)
    if db_files is not None:
        (dist / 'db').mkdir()
        for name, text in db_files.items():
            (dist / 'db' / name).write_text(text)
    return dist


def archive_bytes(files, manifest=None, extra=()):
    """合成发布包（内存 tar.gz）：固定顶层 super-error-log/，白名单路径。"""
    if manifest is None:
        manifest = {'commit': COMMIT, 'run': RUN, 'createdAt': '2026-01-01T00:00:00.000Z'}
    entries = dict(files)
    if not any(info.name == 'super-error-log/dist/main.js' for info, _ in extra):
        entries.setdefault('dist/main.js', 'export {};')
    entries.setdefault('package.json', '{}')
    entries.setdefault('package-lock.json', '{"packages": {}}')
    entries['deploy/ci-release.json'] = json.dumps(manifest)
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode='w:gz') as tar:
        for name, text in entries.items():
            data = text.encode() if isinstance(text, str) else text
            info = tarfile.TarInfo('super-error-log/' + name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
        for info, data in extra:
            tar.addfile(info, io.BytesIO(data) if data is not None else None)
    return buffer.getvalue()


def baseline_archive(registry='registry-v1', db_files=None, manifest=None, extra=()):
    files = {'dist/studentHost/registry.js': registry}
    for name, text in (db_files or {'schema.js': 'schema-v1'}).items():
        files['dist/db/' + name] = text
    return archive_bytes(files, manifest=manifest, extra=extra)


def run_meta(**overrides):
    meta = {'repository': {'full_name': REPO_NAME}, 'head_branch': 'main', 'event': 'push',
            'id': 123, 'head_sha': COMMIT, 'run_attempt': 1, 'path': '.github/workflows/ci.yml'}
    meta.update(overrides)
    return meta


def artifact_listing(name='production-release-' + RUN, expired=False, size=1024):
    return {'total_count': 1, 'artifacts': [{'name': name, 'expired': expired, 'size_in_bytes': size}]}


class FakeRunner:
    """替代 subprocess.run：只应答固定的 gh/git 命令，记录调用；原始输出不外泄。"""

    def __init__(self, archive=None, meta=None, listing=None, pr_files=None,
                 diff=None, ancestor=True, fail=()):
        self.archive = archive if archive is not None else baseline_archive()
        self.meta = meta if meta is not None else run_meta()
        self.listing = listing if listing is not None else artifact_listing()
        self.pr_files = pr_files
        self.diff = diff
        self.ancestor = ancestor
        self.fail = set(fail)
        self.calls = []

    def __call__(self, args, timeout=None, capture_output=False):
        self.calls.append(list(args))
        if args[:2] == ['gh', 'api']:
            key = 'api'
        elif args[:3] == ['gh', 'run', 'download']:
            key = 'download'
        else:
            key = 'git'
        if key in self.fail:
            raise subprocess.TimeoutExpired(args[0], timeout or 1)
        def ok(stdout=b''):
            return types.SimpleNamespace(returncode=0, stdout=stdout, stderr=b'')
        if args[:2] == ['gh', 'api']:
            url = args[2]
            if '/artifacts' in url:
                return ok(json.dumps(self.listing).encode())
            return ok(json.dumps(self.meta).encode())
        if args[:3] == ['gh', 'run', 'download']:
            dest = Path(args[args.index('--dir') + 1])
            (dest / ('super-error-log-ci-%s.tar.gz' % RUN)).write_bytes(self.archive)
            return ok()
        if args[:2] == ['git', 'merge-base']:
            return types.SimpleNamespace(returncode=0 if self.ancestor else 1, stdout=b'', stderr=b'')
        if args[:2] == ['git', 'rev-parse']:
            return ok(b'a' * 40)
        if args[:2] == ['git', 'diff']:
            files = self.pr_files if 'HEAD^1' in args else self.diff
            if files is None:
                return types.SimpleNamespace(returncode=1, stdout=b'', stderr=b'')
            return ok(b''.join(p.encode() + b'\x00' for p in files))
        raise AssertionError('unexpected command: %r' % (args,))


def fake_urlopen(body=None, error=None):
    def urlopen(url, timeout=None):
        assert url == preflight.PUBLIC_VERSION_URL, '只允许固定站点'
        if error is not None:
            raise error
        class Response:
            def __enter__(self):
                return self
            def __exit__(self, *args):
                return False
            def read(self, limit):
                return body
        return Response()
    return urlopen


def version_body(commit=COMMIT, run=RUN):
    return json.dumps({'commit': commit, 'run': run, 'createdAt': '2026-01-01T00:00:00.000Z'}).encode()


class PreflightCase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name).resolve()

    def report(self, dist, runner=None, urlopen=None, event='pull_request', pr='313', before=''):
        return preflight.run_preflight(
            dist, REPO_NAME, event, pr, before,
            runner if runner is not None else FakeRunner(),
            urlopen if urlopen is not None else fake_urlopen(version_body()))


class ConclusionChecks(PreflightCase):
    def test_no_change_is_unchanged_and_auto(self):
        dist = make_dist(self.base / 'local', {'schema.js': 'schema-v1'}, 'registry-v1')
        report = self.report(dist)
        self.assertEqual(report['status'], 'unchanged')
        self.assertEqual(report['protected']['categories'], [])
        self.assertTrue(report['baseline']['verified'])
        self.assertIn('现有自动发布流程', preflight.render_summary(report))

    def test_registry_only_change_is_shared_manual_category(self):
        dist = make_dist(self.base / 'local', {'schema.js': 'schema-v1'}, 'registry-v2')
        report = self.report(dist)
        self.assertEqual(report['status'], 'protected-changed')
        self.assertEqual(report['protected']['categories'], ['account-registry'])
        self.assertEqual(report['protected']['changed'][0]['path'], 'registry.js')
        summary = preflight.render_summary(report)
        self.assertIn('共用一次人工处理', summary)
        self.assertNotIn('单独审批', summary)

    def test_business_db_add_remove_modify_are_listed_separately(self):
        dist = make_dist(self.base / 'local',
                         {'schema.js': 'schema-v2', 'newTable.js': 'added'}, 'registry-v1')
        runner = FakeRunner(archive=baseline_archive(db_files={'schema.js': 'schema-v1', 'dropped.js': 'old'}))
        report = self.report(dist, runner=runner)
        protected = report['protected']
        self.assertEqual(protected['categories'], ['business-db'])
        self.assertEqual([item['path'] for item in protected['added']], ['newTable.js'])
        self.assertEqual([item['path'] for item in protected['removed']], ['dropped.js'])
        self.assertEqual([item['path'] for item in protected['changed']], ['schema.js'])
        self.assertIn('单独审批', preflight.render_summary(report))

    def test_both_categories_when_both_locations_change(self):
        dist = make_dist(self.base / 'local', {'schema.js': 'schema-v2'}, 'registry-v2')
        report = self.report(dist)
        self.assertEqual(report['protected']['categories'], ['account-registry', 'business-db'])

    def test_historical_backlog_same_review_key_across_ui_prs(self):
        # #277 之后未改数据库的 UI PR：本次源范围为空，但产物累计差异与 reviewKey 相同。
        dist = make_dist(self.base / 'local', {'schema.js': 'schema-v1'}, 'registry-v2')
        first = self.report(dist, runner=FakeRunner(pr_files=['client/src/pages/Home.tsx']), pr='311')
        second = self.report(dist, runner=FakeRunner(pr_files=['client/src/components/Chart.tsx']), pr='312')
        self.assertEqual(first['protected']['reviewKey'], second['protected']['reviewKey'])
        self.assertEqual(first['status'], 'protected-changed')
        self.assertFalse(first['sourceScope']['registrySource'])
        self.assertIn('历史变更', preflight.render_summary(first))
        # 线上来源不同 → reviewKey 必须不同（复核绑定来源）。
        other = self.report(dist, urlopen=fake_urlopen(version_body(commit='b' * 40)),
                            runner=FakeRunner(meta=run_meta(head_sha='b' * 40),
                                              archive=baseline_archive(manifest={'commit': 'b' * 40, 'run': RUN})))
        self.assertNotEqual(first['protected']['reviewKey'], other['protected']['reviewKey'])

    def test_missing_local_dist_is_unknown(self):
        report = self.report(self.base / 'absent')
        self.assertEqual((report['status'], report['reason']), ('unknown', 'dist-missing'))

    def test_report_is_advisory_and_never_claims_release_on_unknown(self):
        report = self.report(self.base / 'absent')
        self.assertTrue(report['advisory'])
        summary = preflight.render_summary(report)
        self.assertIn('未知', summary)
        self.assertIn('不宣称可以放行', summary)
        self.assertIn('无权替代服务器的最终比较', summary)


class BaselineEvidenceChecks(PreflightCase):
    def setUp(self):
        super().setUp()
        self.dist = make_dist(self.base / 'local', {'schema.js': 'schema-v1'}, 'registry-v1')

    def assert_unknown(self, reason, runner=None, urlopen=None):
        report = self.report(self.dist, runner=runner, urlopen=urlopen)
        self.assertEqual(report['status'], 'unknown')
        self.assertEqual(report['reason'], reason)
        self.assertIsNone(report['baseline'])
        self.assertIsNone(report['protected'])
        return report

    def test_version_unavailable_cases(self):
        self.assert_unknown('version-unavailable', urlopen=fake_urlopen(error=OSError('down')))
        self.assert_unknown('version-unavailable', urlopen=fake_urlopen(b'<html>not json</html>'))
        self.assert_unknown('version-unavailable', urlopen=fake_urlopen(b'null'))
        self.assert_unknown('version-unavailable', urlopen=fake_urlopen(version_body(commit='xyz')))
        self.assert_unknown('version-unavailable', urlopen=fake_urlopen(version_body(run='123')))
        self.assert_unknown('version-unavailable', urlopen=fake_urlopen(version_body(commit=None)))
        self.assert_unknown('version-unavailable', urlopen=fake_urlopen(b'x' * (preflight.MAX_VERSION_BYTES + 1)))

    def test_run_metadata_mismatch_is_unverified(self):
        for override in ({'repository': {'full_name': 'other/repo'}}, {'head_branch': 'feature'},
                         {'event': 'pull_request'}, {'head_sha': 'b' * 40}, {'run_attempt': 2},
                         {'id': 999}, {'path': '.github/workflows/deploy.yml'}):
            self.assert_unknown('run-unverified', runner=FakeRunner(meta=run_meta(**override)))
        self.assert_unknown('run-unverified', runner=FakeRunner(fail={'api'}))

    def test_only_main_push_is_accepted_and_pinned_by_attempt(self):
        self.assert_unknown('run-unverified', runner=FakeRunner(meta=run_meta(event='workflow_call')))
        runner = FakeRunner()
        self.assertEqual(self.report(self.dist, runner=runner)['status'], 'unchanged')
        self.assertTrue(any('actions/runs/123/attempts/1' in arg for cmd in runner.calls for arg in cmd))

    def test_changed_live_version_during_download_is_unknown(self):
        responses = iter([version_body(), version_body(commit='c' * 40)])
        self.assert_unknown('version-unavailable', urlopen=lambda *args, **kwargs: fake_urlopen(next(responses))(*args, **kwargs))

    def test_missing_full_manifest_or_unsafe_paths_are_not_trusted(self):
        path = self.dist / 'db' / 'invalid\\n# title.js'
        path.write_text('not a release')
        report = self.report(self.dist)
        self.assertEqual(report['status'], 'unknown')
        self.assertNotIn('title.js', preflight.render_summary(report))

    def test_fingerprints_are_included_even_without_changes(self):
        report = self.report(self.dist)
        self.assertEqual(report['protected']['candidate'], preflight.protected_fingerprints(self.dist))
        self.assertEqual(report['protected']['candidate'], report['protected']['baseline'])
        self.assertEqual(len(report['protected']['candidateSha256']), 64)

    def test_artifact_missing_expired_or_download_failure_is_unknown(self):
        self.assert_unknown('artifact-unavailable', runner=FakeRunner(listing={'artifacts': []}))
        self.assert_unknown('artifact-unavailable', runner=FakeRunner(listing=artifact_listing(expired=True)))
        self.assert_unknown('artifact-unavailable',
                            runner=FakeRunner(listing=artifact_listing(name='production-release-999-1')))
        self.assert_unknown('artifact-unavailable', runner=FakeRunner(fail={'download'}))
        # 下载到的内容不是合法 gzip/tar → 按不安全归档处理。
        self.assert_unknown('archive-unsafe', runner=FakeRunner(archive=b'not a tar.gz at all'))

    def test_inner_manifest_mismatch_is_unknown(self):
        self.assert_unknown('manifest-mismatch',
                            runner=FakeRunner(archive=baseline_archive(manifest={'commit': 'b' * 40, 'run': RUN})))
        self.assert_unknown('manifest-mismatch',
                            runner=FakeRunner(archive=baseline_archive(manifest={'commit': COMMIT, 'run': '999-1'})))
        # 缺少内部清单 / 必需文件 → 不是可用基准。
        files = {'dist/studentHost/registry.js': 'registry-v1', 'dist/db/schema.js': 'schema-v1'}
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode='w:gz') as tar:
            for name, text in files.items():
                data = text.encode()
                info = tarfile.TarInfo('super-error-log/' + name)
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
        self.assert_unknown('manifest-mismatch', runner=FakeRunner(archive=buffer.getvalue()))

    def test_directory_is_not_a_required_file(self):
        fake = tarfile.TarInfo('super-error-log/dist/main.js')
        fake.type = tarfile.DIRTYPE
        archive = baseline_archive(extra=[(fake, None)])
        self.assert_unknown('manifest-mismatch', runner=FakeRunner(archive=archive))

    def test_raw_errors_and_tokens_never_appear_in_report_or_summary(self):
        def failed(args, **kwargs):
            if args[0] == 'gh':
                return types.SimpleNamespace(returncode=1, stdout=b'GH_TOKEN=secret-raw-error',
                                             stderr=b'GH_TOKEN=secret-raw-error')
            return FakeRunner()(args, **kwargs)
        report = self.assert_unknown('run-unverified', runner=failed)
        text = json.dumps(report, ensure_ascii=False) + preflight.render_summary(report)
        self.assertNotIn('secret-raw-error', text)
        self.assertNotIn('GH_TOKEN', text)

    def test_unexpected_exception_becomes_internal_error_not_crash(self):
        with patch.object(preflight, 'protected_fingerprints', side_effect=RuntimeError('boom with secret details')):
            report = preflight.run_preflight(self.dist, REPO_NAME, 'pull_request', '313', '',
                                             FakeRunner(), fake_urlopen(version_body()))
        self.assertEqual((report['status'], report['reason']), ('unknown', 'internal-error'))
        self.assertNotIn('secret', json.dumps(report))


class ArchiveSafetyChecks(PreflightCase):
    def read(self, data):
        path = self.base / 'release.tar.gz'
        path.write_bytes(data)
        return preflight.read_release_archive(path)

    def test_valid_archive_fingerprints_match_local(self):
        wanted, dirs, manifest = self.read(baseline_archive())
        fingerprints = preflight.baseline_fingerprints(wanted, dirs)
        local = preflight.protected_fingerprints(make_dist(self.base / 'local', {'schema.js': 'schema-v1'}))
        self.assertEqual(fingerprints, local)
        self.assertEqual(manifest['commit'], COMMIT)

    def unsafe(self, extra):
        with self.assertRaises(preflight.PreflightError) as caught:
            self.read(baseline_archive(extra=extra))
        self.assertEqual(caught.exception.reason, 'archive-unsafe')

    def test_absolute_path_rejected(self):
        info = tarfile.TarInfo('/etc/passwd')
        info.size = 1
        self.unsafe([(info, b'x')])

    def test_traversal_rejected(self):
        info = tarfile.TarInfo('super-error-log/dist/../../evil.js')
        info.size = 1
        self.unsafe([(info, b'x')])

    def test_symlink_and_hardlink_rejected(self):
        link = tarfile.TarInfo('super-error-log/dist/link.js')
        link.type = tarfile.SYMTYPE
        link.linkname = '/etc/passwd'
        self.unsafe([(link, None)])
        hard = tarfile.TarInfo('super-error-log/dist/hard.js')
        hard.type = tarfile.LNKTYPE
        hard.linkname = 'super-error-log/dist/main.js'
        self.unsafe([(hard, None)])

    def test_duplicate_entry_rejected(self):
        info = tarfile.TarInfo('super-error-log/dist/db/schema.js')
        info.size = 4
        self.unsafe([(info, b'evil')])

    def test_whitelist_violation_rejected(self):
        info = tarfile.TarInfo('super-error-log/evil.sh')
        info.size = 1
        self.unsafe([(info, b'x')])
        src = tarfile.TarInfo('super-error-log/src/main.ts')
        src.size = 1
        self.unsafe([(src, b'x')])

    def test_wrong_root_rejected(self):
        info = tarfile.TarInfo('other-root/dist/main.js')
        info.size = 1
        self.unsafe([(info, b'x')])

    def test_entry_count_limit(self):
        extra = []
        for index in range(preflight.MAX_ENTRIES + 1):
            info = tarfile.TarInfo('super-error-log/dist/db/f%d.js' % index)
            info.size = 0
            extra.append((info, b''))
        self.unsafe(extra)

    def test_unpacked_size_limit(self):
        # 目录条目同样计入展开大小（与服务器一致）；声明超限即拒绝。
        info = tarfile.TarInfo('super-error-log/dist/db/huge')
        info.type = tarfile.DIRTYPE
        info.size = preflight.MAX_UNPACKED + 1
        self.unsafe([(info, None)])

    def test_compressed_size_limit(self):
        path = self.base / 'big.tar.gz'
        path.write_bytes(os.urandom(preflight.MAX_ARCHIVE + 1))
        with self.assertRaises(preflight.PreflightError) as caught:
            preflight.read_release_archive(path)
        self.assertEqual(caught.exception.reason, 'archive-unsafe')

    def test_missing_required_files_rejected(self):
        # 缺少 package-lock.json（服务器要求的必需文件之一）→ 不是可用基准。
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode='w:gz') as tar:
            for name in ('dist/main.js', 'package.json', 'deploy/ci-release.json',
                         'dist/studentHost/registry.js', 'dist/db/schema.js'):
                text = json.dumps(IDENTITY) if name.endswith('.json') and 'ci-release' in name else 'x'
                info = tarfile.TarInfo('super-error-log/' + name)
                info.size = len(text)
                tar.addfile(info, io.BytesIO(text.encode()))
        with self.assertRaises(preflight.PreflightError) as caught:
            self.read(buffer.getvalue())
        self.assertEqual(caught.exception.reason, 'manifest-mismatch')


class ServerParityChecks(PreflightCase):
    """预检结论必须与服务器 check_migrations 的放行/拒绝完全一致（含缺失与空目录）。"""

    def build(self, root, db_files, registry):
        make_dist(root, db_files, registry)
        return root

    def check_pair(self, old_db, old_registry, new_db, new_registry):
        self.pair_index = getattr(self, 'pair_index', 0) + 1
        base = self.base / ('pair-%d' % self.pair_index)
        previous = self.build(base / 'previous', old_db, old_registry)
        release = self.build(base / 'release', new_db, new_registry)
        try:
            server.check_migrations(release, previous)
            server_rejects = False
        except ValueError:
            server_rejects = True
        baseline = preflight.protected_fingerprints(previous / 'dist')
        current = preflight.protected_fingerprints(release / 'dist')
        delta = preflight.compare_protected(baseline, current)
        self.assertEqual(bool(delta['categories']), server_rejects,
                         'parity broken: old=%r new=%r' % ((old_db, old_registry), (new_db, new_registry)))

    def test_parity_matrix(self):
        base = {'schema.js': 'v1'}
        self.check_pair(base, 'r1', base, 'r1')                      # 无变化
        self.check_pair(base, 'r1', base, 'r2')                      # 仅账号库
        self.check_pair(base, 'r1', {'schema.js': 'v2'}, 'r1')       # 业务库修改
        self.check_pair(base, 'r1', {'schema.js': 'v1', 'x.js': 'a'}, 'r1')  # 业务库新增
        self.check_pair({'schema.js': 'v1', 'x.js': 'a'}, 'r1', base, 'r1')  # 业务库删除
        self.check_pair(None, 'r1', base, 'r1')                      # 基准缺失 dist/db
        self.check_pair(base, None, base, 'r1')                      # 基准缺失 registry.js
        self.check_pair(base, 'r1', None, 'r1')                      # 本次缺失 dist/db（旧非空）
        self.check_pair({}, 'r1', None, 'r1')                        # 旧空目录 + 新缺失：服务器放行
        self.check_pair(None, 'r1', None, 'r1')                      # 两侧都缺 db：服务器仍拒绝（old 不存在）


class SourceScopeChecks(PreflightCase):
    def scope(self, runner, event='pull_request', pr='313', before=''):
        return preflight.source_scope(event, REPO_NAME, pr, before, runner)

    def test_pr_files_map_to_source_categories(self):
        runner = FakeRunner(pr_files=['src/studentHost/registry.ts', 'src/db/schema.ts', 'client/src/App.tsx'])
        scope = self.scope(runner)
        self.assertEqual(scope['status'], 'ok')
        self.assertTrue(scope['registrySource'])
        self.assertTrue(scope['businessSource'])
        self.assertEqual(scope['count'], 3)
        self.assertNotIn('paths', scope)
        self.assertTrue(all(command[0] == 'git' for command in runner.calls))

    def test_push_with_known_parent_uses_diff(self):
        runner = FakeRunner(diff=['src/db/schema.ts'])
        scope = self.scope(runner, event='push', pr='', before='c' * 40)
        self.assertEqual(scope['status'], 'ok')
        self.assertTrue(scope['businessSource'])
        self.assertIn(['git', 'diff', '--no-renames', '--name-only', '-z', 'c' * 40, 'HEAD'], runner.calls)

    def test_unknown_push_parent_is_unknown(self):
        for before in ('', '0' * 40, 'not-a-sha'):
            self.assertEqual(self.scope(FakeRunner(diff=['x']), event='push', before=before)['status'], 'unknown')
        self.assertEqual(self.scope(FakeRunner(diff=['x'], ancestor=False), event='push', before='c' * 40)['status'], 'unknown')

    def test_unsafe_or_failed_listing_is_unknown(self):
        self.assertEqual(self.scope(FakeRunner(pr_files=['../escape']))['status'], 'unknown')
        self.assertEqual(self.scope(FakeRunner(pr_files=['/absolute']))['status'], 'unknown')
        self.assertEqual(self.scope(FakeRunner(pr_files=None))['status'], 'unknown')

    def test_source_unknown_does_not_block_artifact_conclusion(self):
        dist = make_dist(self.base / 'local', {'schema.js': 'schema-v1'}, 'registry-v2')
        report = self.report(dist, runner=FakeRunner(pr_files=None))
        self.assertEqual(report['sourceScope']['status'], 'unknown')
        self.assertEqual(report['status'], 'protected-changed')


class WorkflowPolicyChecks(unittest.TestCase):
    """工作流与权限单独复核：只读、有界、不阻断、不新增必需检查、不碰发布授权。"""

    @classmethod
    def setUpClass(cls):
        cls.ci = (REPO / '.github/workflows/ci.yml').read_text()
        cls.server_job = cls.ci.split('  server:')[1].split('  ios-unit:')[0]

    def test_server_permissions_are_read_only(self):
        permissions = self.server_job.split('permissions:')[1].split('env:')[0]
        self.assertNotIn('pull-requests:', permissions)
        self.assertIn('persist-credentials: false', self.server_job)
        self.assertIn('fetch-depth: 2', self.server_job)
        for line in ('contents: read', 'actions: read'):
            self.assertIn(line, permissions)
        self.assertNotIn('write', permissions)
        self.assertNotIn('secrets.', self.server_job)

    def test_advisory_step_is_bounded_and_non_blocking(self):
        step = self.server_job.split('- name: Migration preflight (advisory)')[1].split('- name:')[0]
        self.assertIn('continue-on-error: true', step)
        self.assertIn('timeout-minutes: 4', step)
        self.assertIn("if: github.event_name == 'push' && github.ref == 'refs/heads/main'", step)
        self.assertIn('GH_TOKEN: ${{ github.token }}', step)
        self.assertIn('--export-candidate', self.server_job)
        trusted = (REPO / '.github/workflows/migration-advisory.yml').read_text()
        for required in ('workflow_run:', 'types: [completed]', 'actions: read', 'contents: read',
                         "github.event.workflow_run.event == 'pull_request'", "github.event.workflow_run.path == '.github/workflows/ci.yml'",
                         'persist-credentials: false', 'ref: ${{ github.sha }}', 'continue-on-error: true',
                         '--compare-candidate', 'python3 -I', 'GH_TOKEN: ${{ github.token }}'):
            self.assertIn(required, trusted)
        for forbidden in ('secrets.', ': write', 'pull_request_target', 'cache:', 'npm ', 'ref: ${{ github.event'):
            self.assertNotIn(forbidden, trusted)
        self.assertIn('scripts/ci-migration-preflight.py', step)
        # GH_TOKEN 只出现在预检步骤里。
        self.assertEqual(self.ci.count('GH_TOKEN'), 1)

    def test_step_runs_after_build_and_before_tests(self):
        build = self.server_job.index('- name: Build')
        advisory = self.server_job.index('- name: Migration preflight (advisory)')
        playwright = self.server_job.index('- name: Install Playwright Chromium')
        self.assertLess(build, advisory)
        self.assertLess(advisory, playwright)

    def test_no_new_job_and_release_authorization_unchanged(self):
        jobs = [line.strip().rstrip(':') for line in self.ci.splitlines()
                if line.startswith('  ') and not line.startswith('   ') and line.endswith(':')
                and line.strip().rstrip(':') in ('changes', 'server', 'ios-unit', 'deploy')]
        self.assertEqual(jobs, ['changes', 'server', 'ios-unit', 'deploy'])
        deploy = self.ci.split('  deploy:')[1]
        self.assertIn("needs.server.result == 'success'", deploy)
        self.assertIn('SEL_DEPLOY_SSH_KEY: ${{ secrets.SEL_DEPLOY_SSH_KEY }}', deploy)
        self.assertIn("github.event_name == 'push'", deploy)
        # 全局权限仍只读；预检不新增必需检查（仍是 server 一个 job 内的步骤）。
        self.assertIn('permissions:\n  contents: read', self.ci)

    def test_preflight_script_has_no_deploy_credentials_or_shell(self):
        text = SOURCE.read_text()
        for forbidden in ('SEL_DEPLOY', 'ssh', 'shell=True', 'eval(', 'exec('):
            self.assertNotIn(forbidden, text)
        # 站点只读固定 URL；gh 命令固定前缀。
        self.assertIn("PUBLIC_VERSION_URL = 'https://study.pccoding666.com/s/version'", text)


class CandidateChecks(PreflightCase):
    def setUp(self):
        super().setUp()
        self.dist = make_dist(self.base / 'local', {'schema.js': 'schema-v1'}, 'registry-v1')
        self.scope = {'status': 'ok', 'count': 2, 'registrySource': False, 'businessSource': False}
        self.candidate = {'schema': 'sel-candidate/v1', 'run': '867-2', 'head': 'c' * 40,
                          'scope': self.scope, 'protected': preflight.protected_fingerprints(self.dist)}

    @staticmethod
    def pack(content, name='fingerprints.json', twice=False):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, 'w', zipfile.ZIP_DEFLATED) as z:
            z.writestr(name, content)
            if twice:
                z.writestr('ignored.py', b'x')
        return buf.getvalue()

    def compare(self, raw=None, digest=None, expired=False, size=None):
        raw = raw if raw is not None else self.pack(json.dumps(self.candidate))
        other = FakeRunner()
        def runner(args, **kwargs):
            if args[0] != 'gh':
                self.fail('不应运行来自 PR 的任何命令')
            if args[1:3] == ['api', 'repos/' + REPO_NAME + '/actions/runs/867/artifacts?per_page=100']:
                artifact = {'id': 775, 'expired': expired, 'name': 'sel-candidate-867-2',
                            'size_in_bytes': size or len(raw),
                            'digest': digest or 'sha256:' + preflight.sha256_hex(raw)}
                return types.SimpleNamespace(returncode=0, stdout=json.dumps({'artifacts': [artifact]}).encode())
            if args[1:3] == ['api', 'repos/' + REPO_NAME + '/actions/artifacts/775/zip']:
                return types.SimpleNamespace(returncode=0, stdout=raw)
            return other(args, **kwargs)
        return preflight.compare_candidate(REPO_NAME, '867-2', 'c' * 40, runner, fake_urlopen(version_body()))

    def test_clean_runner_compares_data_only(self):
        report = self.compare()
        self.assertEqual(report['status'], 'unchanged')
        self.assertEqual(report['candidateRun'], '867-2')
        self.assertEqual(report['candidateHead'], 'c' * 40)
        self.assertIn('候选', preflight.render_summary(report))
        self.candidate['protected']['dist/db']['schema.js'] = '1' * 64
        self.assertEqual(self.compare()['protected']['categories'], ['business-db'])

    def test_strict_artifact_archive_contents(self):
        data = json.dumps(self.candidate)
        for raw in (b'no', self.pack(data, '../fingerprints.json'), self.pack(data, twice=True),
                    self.pack(data + ' ' * 75000), self.pack('{"schema":1,' + data[1:]),
                    self.pack('{"schema":"sel-candidate/v1",' + data[1:])):
            self.assertEqual(self.compare(raw)['status'], 'unknown')
        for opts in ({'digest': 'sha256:' + '1' * 64}, {'expired': True}, {'size': 190000}):
            self.assertEqual(self.compare(**opts)['status'], 'unknown')

    def test_malformed_candidate_identity_scope_and_hashes_are_unknown(self):
        for path, value in [(('head',), 'a' * 40), (('run',), '867-1'), (('other',), ''),
                            (('scope','count'), True), (('scope','registrySource'), 'yes'),
                            (('protected','dist/db'), {'../one': '1' * 64}),
                            (('protected','dist/db'), {'one': 'x' * 64}),
                            (('protected','dist/studentHost/registry.js'), {'x': '2' * 64})]:
            candidate = json.loads(json.dumps(self.candidate))
            target = candidate if len(path) == 1 else candidate[path[0]]
            target[path[-1]] = value
            self.assertEqual(self.compare(self.pack(json.dumps(candidate)))['status'], 'unknown')

    def test_pr_writes_fingerprints_with_no_authenticated_calls(self):
        out = self.base / 'fingerprints.json'
        runner = FakeRunner()
        env = {'GITHUB_EVENT_NAME': 'pull_request', 'GITHUB_REPOSITORY': REPO_NAME,
               'SEL_PREFLIGHT_PR': '12', 'SEL_CANDIDATE_RUN': '867-2', 'SEL_CANDIDATE_HEAD': 'c' * 40}
        with patch.dict(os.environ, env, clear=True), patch.object(preflight.subprocess, 'run', runner), \
                patch.object(preflight, 'public_get') as network, patch('sys.stdout', new_callable=io.StringIO):
            preflight.main(['--dist', str(self.dist), '--export-candidate', str(out)])
        self.assertTrue(all(call[0] == 'git' for call in runner.calls))
        network.assert_not_called()
        self.assertEqual(json.loads(out.read_text())['protected'], self.candidate['protected'])



class MainOutputChecks(PreflightCase):
    def test_main_writes_json_and_summary_and_exits_zero(self):
        dist = make_dist(self.base / 'local', {'schema.js': 'schema-v1'}, 'registry-v2')
        output = self.base / 'report.json'
        summary = self.base / 'summary.md'
        env = {'GITHUB_REPOSITORY': REPO_NAME, 'GITHUB_EVENT_NAME': 'push',
               'SEL_PREFLIGHT_PR': '', 'SEL_PREFLIGHT_BEFORE': 'd' * 40}
        runner = FakeRunner(pr_files=['client/src/App.tsx'])
        with patch.dict(os.environ, env, clear=True), \
                patch.object(preflight.subprocess, 'run', runner), \
                patch.object(preflight, 'public_get', fake_urlopen(version_body())), \
                patch('sys.stdout', new_callable=io.StringIO) as stdout:
            code = preflight.main(['--dist', str(dist), '--output', str(output), '--summary', str(summary)])
        self.assertEqual(code, 0)
        report = json.loads(output.read_text())
        self.assertEqual(report['status'], 'protected-changed')
        self.assertEqual(report, json.loads(stdout.getvalue().split(' ', 1)[1]))
        self.assertIn('迁移预检', summary.read_text())
        self.assertIn('reviewKey', summary.read_text())


if __name__ == '__main__':
    unittest.main()

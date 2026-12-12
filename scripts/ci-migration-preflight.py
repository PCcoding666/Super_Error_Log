#!/usr/bin/env python3
"""迁移预检（仅提示，issue #313）。Python 3 标准库，无第三方依赖。

在 CI 构建后回答一个问题：这次发布相对「已验证的线上版本」，受保护产物
（dist/db 与 dist/studentHost/registry.js，和服务器 check_migrations 同一口径）
有没有累积差异——包括尚未发布的历史积压（如 #277 之后的纯 UI PR）。

证据链（任何一环缺失都报 unknown，绝不宣称可以放行）：
  1. 只读固定站点 /s/version，取 commit 与 run（run_id-attempt）。
  2. 用 gh 只读接口核对该 run 来自本仓库 main、SHA/attempt 匹配、工作流文件固定。
  3. 下载该 run 的 production-release-<run> 发布包；归档只当数据在内存里读，
     不解包到磁盘、不执行其中任何代码；再核对包内 deploy/ci-release.json。
  4. 按服务器规则比较相对路径 + SHA-256（含增删）。

本脚本只读、只提示：比较结果不改变退出码，不阻断 CI，不新增必需检查，不替代服务器
最终独立比较。GH_TOKEN 只用于固定的 gh 只读命令；原始响应与错误一律不输出。
"""
import argparse
import hashlib
import importlib.util
import io
import ssl
import stat
import zipfile
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request


def _load_shared_origin():
    """用绝对 __file__ 路径加载共享固定源站读取器；不注入 sys.path、不改环境。

    加载失败（文件缺失等）时返回 None，预检退回「仅域名」口径，绝不触网兜底。
    """
    try:
        path = Path(__file__).resolve().parents[1] / 'deploy/ci/origin_version.py'
        spec = importlib.util.spec_from_file_location('sel_origin_version', str(path))
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module
    except Exception:
        return None


_ORIGIN = _load_shared_origin()


def _pinned_reader():
    """真实固定源站读取器（仅在可信预检主流程注入）；模块不可用时返回 None。

    PR 导出路径不调用基准核对，因此永远拿不到这个读取器，也不获得任何额外访问。
    """
    return _ORIGIN.read_pinned_version if _ORIGIN is not None else None

PUBLIC_VERSION_URL = 'https://study.pccoding666.com/s/version'
CI_WORKFLOW_PATH = '.github/workflows/ci.yml'
PROTECTED_DIR = 'dist/db'
PROTECTED_FILE = 'dist/studentHost/registry.js'
COMMIT_SHAPE = re.compile(r'[0-9a-f]{40}\Z')
RUN_SHAPE = re.compile(r'[0-9]{1,16}-[0-9]{1,4}\Z')
# 与服务器 sel-ci-deploy.py 相同的归档限额。
MAX_ARCHIVE = 32 * 1024 * 1024
MAX_UNPACKED = 128 * 1024 * 1024
MAX_ENTRIES = 10000
MAX_VERSION_BYTES = 64 * 1024
FILE_PATH = re.compile(r'[A-Za-z0-9_.+/-]{1,240}\Z')
REPOSITORY = 'PCcoding666/Super_Error_Log'
# 固定原因码：只输出这些词，不输出原始响应/错误文本。
REASONS = (
    'version-unavailable', 'run-unverified', 'artifact-unavailable',
    'archive-unsafe', 'manifest-mismatch', 'dist-missing', 'internal-error', 'candidate-unavailable',
)


class PreflightError(Exception):
    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


def sha256_hex(data):
    return hashlib.sha256(data).hexdigest()


def fingerprint_location(location):
    """与服务器 check_migrations 完全同口径：目录=排序相对路径+SHA-256；单文件=文件名+SHA-256。

    位置不存在返回 None（服务器对缺失的旧版本一律按「需要人工发布」处理）。
    """
    if location.is_symlink() or location.parent.is_symlink():
        raise PreflightError('archive-unsafe')
    if not location.exists():
        return None
    files = sorted(location.rglob('*')) if location.is_dir() else [location]
    result = {}
    for entry in files:
        if entry.is_symlink() or not FILE_PATH.fullmatch(entry.relative_to(location.parent).as_posix()):
            raise PreflightError('archive-unsafe')
        if entry.is_file():
            key = str(entry.relative_to(location)) if location.is_dir() else entry.name
            result[key] = sha256_hex(entry.read_bytes())
    return result


def protected_fingerprints(dist_root):
    """dist_root 是构建产物 dist 目录；键保持与服务器一致的发布包相对路径。"""
    if dist_root.is_symlink():
        raise PreflightError('archive-unsafe')
    return {relative: fingerprint_location(dist_root / relative.split('/', 1)[1])
            for relative in (PROTECTED_DIR, PROTECTED_FILE)}


def read_release_archive(archive_path):
    """只把发布包当数据读：内存中校验并取出受保护文件与内部清单，绝不写盘、绝不执行。

    安全规则与服务器 safe_unpack 一致：固定顶层目录、拒绝绝对路径/../链接/特殊文件/
    重复条目/白名单外路径，条目数与展开大小受限。
    """
    if archive_path.stat().st_size > MAX_ARCHIVE:
        raise PreflightError('archive-unsafe')
    wanted = {}
    dir_keys = set()
    manifest = None
    seen, file_keys, size, count = set(), set(), 0, 0
    try:
        with tarfile.open(str(archive_path), 'r:gz') as tar:
            for entry in tar:
                count += 1
                parts = PurePosixPath(entry.name).parts
                if (count > MAX_ENTRIES or entry.name.startswith('/') or '..' in parts
                        or not parts or parts[0] != 'super-error-log'
                        or not (entry.isdir() or entry.isfile())):
                    raise PreflightError('archive-unsafe')
                relative = parts[1:]
                if not relative:
                    if not entry.isdir():
                        raise PreflightError('archive-unsafe')
                    continue
                allowed = relative[0] in ('dist', 'deploy') or (
                    len(relative) == 1 and entry.isfile()
                    and relative[0] in ('package.json', 'package-lock.json', '.env.example'))
                key = '/'.join(relative)
                if (key == PROTECTED_FILE or key.startswith(PROTECTED_DIR + '/')) and not FILE_PATH.fullmatch(key):
                    raise PreflightError('archive-unsafe')
                if not allowed or key in seen:
                    raise PreflightError('archive-unsafe')
                seen.add(key)
                size += entry.size
                if size > MAX_UNPACKED:
                    raise PreflightError('archive-unsafe')
                if not entry.isfile():
                    dir_keys.add(key)
                    continue
                file_keys.add(key)
                if key == 'deploy/ci-release.json':
                    manifest = json.loads(tar.extractfile(entry).read().decode('utf-8'))
                elif key == PROTECTED_FILE or key.startswith(PROTECTED_DIR + '/'):
                    wanted[key] = tar.extractfile(entry).read()
    except PreflightError:
        raise
    except Exception:
        # 畸形 gzip/tar、损坏 JSON 等一律按不安全归档处理，不输出原始错误。
        raise PreflightError('archive-unsafe')
    # 与服务器一样的完整性要求：缺任何必需文件都不是可用基准。
    if manifest is None or not {'dist/main.js', 'package.json', 'package-lock.json'} <= file_keys:
        raise PreflightError('manifest-mismatch')
    return wanted, dir_keys, manifest


def baseline_fingerprints(wanted, dir_keys):
    """把归档内读到的受保护文件整理成与本地相同的指纹口径（None=位置不存在，{}=存在但无文件）。"""
    db_present = PROTECTED_DIR in dir_keys or any(k.startswith(PROTECTED_DIR + '/') for k in wanted)
    db_files = {key[len(PROTECTED_DIR) + 1:]: sha256_hex(data)
                for key, data in wanted.items() if key.startswith(PROTECTED_DIR + '/')}
    registry = wanted.get(PROTECTED_FILE)
    return {
        PROTECTED_DIR: db_files if db_present else None,
        PROTECTED_FILE: {PROTECTED_FILE.rsplit('/', 1)[1]: sha256_hex(registry)} if registry is not None else None,
    }


def compare_protected(baseline, current):
    """按相对路径 + SHA-256 比较（含增删），口径与服务器 check_migrations 一致：

    基准位置不存在 → 一律差异（服务器对缺失旧版本直接拒绝）；
    本次位置不存在按空指纹处理（服务器对不存在的 new 同样得到空列表）。
    """
    added, removed, changed, baseline_missing = [], [], [], []
    for relative in (PROTECTED_DIR, PROTECTED_FILE):
        old, new = baseline.get(relative), current.get(relative)
        if old is None:
            baseline_missing.append(relative)
        old_keys = set(old or {})
        new_keys = set(new or {})
        for key in sorted(new_keys - old_keys):
            added.append({'location': relative, 'path': key, 'sha256': new[key]})
        for key in sorted(old_keys - new_keys):
            removed.append({'location': relative, 'path': key, 'sha256': old[key]})
        for key in sorted(old_keys & new_keys):
            if old[key] != new[key]:
                changed.append({'location': relative, 'path': key,
                                'oldSha256': old[key], 'sha256': new[key]})
    touched = {item['location'] for item in added + removed + changed} | set(baseline_missing)
    categories = []
    if PROTECTED_FILE in touched:
        categories.append('account-registry')
    if PROTECTED_DIR in touched:
        categories.append('business-db')
    return {'added': added, 'removed': removed, 'changed': changed,
            'baselineMissing': baseline_missing, 'categories': categories}


def review_key(identity, delta):
    """稳定摘要：同一线上来源 + 同一受保护产物差异 → 同一个 reviewKey，可共用一份风险复核。"""
    payload = {'baseline': identity,
               'delta': {kind: delta[kind] for kind in ('added', 'removed', 'changed', 'baselineMissing')}}
    return 'sha256:' + sha256_hex(json.dumps(payload, sort_keys=True, ensure_ascii=False).encode('utf-8'))


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_args):
        return None


def public_get(url, timeout):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    return opener.open(url, timeout=timeout)


def _domain_get_body(urlopen):
    """只读固定站点 /s/version 的受限正文；原始异常向上抛，供分类是否传输失败。"""
    with urlopen(PUBLIC_VERSION_URL, timeout=10) as response:
        return response.read(MAX_VERSION_BYTES + 1)


def _check_identity(version):
    """校验身份字典形状；任何非法都是 version-unavailable。"""
    if not isinstance(version, dict):
        raise PreflightError('version-unavailable')
    commit, run = version.get('commit'), version.get('run')
    if not isinstance(commit, str) or not COMMIT_SHAPE.match(commit):
        raise PreflightError('version-unavailable')
    if not isinstance(run, str) or not RUN_SHAPE.match(run):
        raise PreflightError('version-unavailable')
    return {'commit': commit, 'run': run}


def _version_from_body(body):
    """严格校验字段形状；任何非法都是 version-unavailable。"""
    if len(body) > MAX_VERSION_BYTES:
        raise PreflightError('version-unavailable')
    try:
        version = json.loads(body.decode('utf-8'))
    except Exception:
        raise PreflightError('version-unavailable')
    return _check_identity(version)


def read_public_version(urlopen):
    """只读固定站点 /s/version；严格校验字段形状，任何异常都是 version-unavailable。"""
    try:
        body = _domain_get_body(urlopen)
    except Exception:
        raise PreflightError('version-unavailable')
    return _version_from_body(body)


def _is_transport_failure(exc):
    """是否为「拿到任何可信 HTTP 响应之前」的连接失败（DNS/超时/握手中断/EOF）。

    证书校验失败、HTTP 错误响应、非法正文都不算传输失败，绝不触发固定源站兜底。
    """
    if isinstance(exc, urllib.error.HTTPError):
        return False  # 已收到 HTTP 响应（即便是错误码）
    reason = exc.reason if isinstance(exc, urllib.error.URLError) else exc
    if isinstance(reason, ssl.SSLCertVerificationError):
        return False  # 证书校验失败：不是网络不可达
    # 其余 TLS 错误（握手 EOF/重置）与 OS/网络/超时错误属于传输失败。
    return isinstance(reason, (ssl.SSLError, TimeoutError, OSError))


def _read_source_identity(source, urlopen, pinned_reader):
    """按已选定的同一来源再读一次身份；失败一律 version-unavailable，绝不中途换来源。"""
    if source == 'pinned-origin':
        try:
            return _check_identity(pinned_reader())
        except Exception:
            raise PreflightError('version-unavailable')
    return read_public_version(urlopen)


def _first_identity(urlopen, pinned_reader):
    """首次采样决定来源：域名健康用域名；仅当域名传输失败且提供了固定源站读取器才兜底。

    返回 (身份, 来源, 域名是否传输失败)。证书/HTTP/正文异常或无读取器时直接未知。
    """
    try:
        body = _domain_get_body(urlopen)
    except Exception as exc:
        if pinned_reader is not None and _is_transport_failure(exc):
            try:
                identity = pinned_reader()
            except Exception:
                raise PreflightError('version-unavailable')
            return _check_identity(identity), 'pinned-origin', True
        raise PreflightError('version-unavailable')
    return _version_from_body(body), 'public-domain', False


def gh_json(args, runner):
    """固定 gh 只读命令；原始输出只在内存里解析，错误一律丢弃文本、只留原因码。"""
    try:
        result = runner(args, timeout=30, capture_output=True)
    except Exception:
        raise PreflightError('run-unverified')
    if result.returncode != 0:
        raise PreflightError('run-unverified')
    try:
        return json.loads(result.stdout.decode('utf-8'))
    except Exception:
        raise PreflightError('run-unverified')


def verify_run_metadata(meta, repo, identity):
    """核对该 run 来自本仓库 main 的推送、SHA 与 attempt 匹配、工作流文件固定。

    公开 run 属于调用者 ci.yml。已手工完成发布的同一份包可能来自失败的自动发布记录，
    因此以两次公网身份、指定 attempt 和对应的包内标识共同核实，不能从结论推断上线。
    """
    run_id, attempt = identity['run'].split('-')
    if not isinstance(meta, dict):
        raise PreflightError('run-unverified')
    repository = meta.get('repository')
    checks = (
        isinstance(repository, dict) and repository.get('full_name') == repo,
        meta.get('head_branch') == 'main',
        repo == REPOSITORY,
        str(meta.get('id')) == run_id,
        meta.get('event') == 'push',
        meta.get('head_sha') == identity['commit'],
        str(meta.get('run_attempt')) == attempt,
        meta.get('path') == CI_WORKFLOW_PATH,
    )
    if not all(checks):
        raise PreflightError('run-unverified')
    return run_id


def find_artifact(listing, run):
    """在该 run 的产物里找 production-release-<run>；缺失或已过期都不可用。"""
    if not isinstance(listing, dict) or not isinstance(listing.get('artifacts'), list):
        raise PreflightError('artifact-unavailable')
    for artifact in listing['artifacts']:
        if not isinstance(artifact, dict) or artifact.get('name') != 'production-release-' + run:
            continue
        if artifact.get('expired') is not False:
            raise PreflightError('artifact-unavailable')
        size = artifact.get('size_in_bytes')
        if not isinstance(size, int) or size <= 0 or size > MAX_ARCHIVE:
            raise PreflightError('artifact-unavailable')
        return artifact
    raise PreflightError('artifact-unavailable')


def download_baseline(run_id, identity, repo, dest, runner):
    """gh run download 固定命令；产物 zip 由 gh 解出，内层发布包仍只在内存里读。"""
    name = 'production-release-' + identity['run']
    try:
        result = runner(['gh', 'run', 'download', run_id, '--repo', repo, '--name', name, '--dir', str(dest)],
                        timeout=120, capture_output=True)
    except Exception:
        raise PreflightError('artifact-unavailable')
    if result.returncode != 0:
        raise PreflightError('artifact-unavailable')
    archives = sorted(dest.glob('*.tar.gz'))
    if (len(archives) != 1 or archives[0].is_symlink() or not archives[0].is_file()
            or archives[0].name != 'super-error-log-ci-%s.tar.gz' % identity['run']
            or archives[0].stat().st_size > MAX_ARCHIVE):
        raise PreflightError('artifact-unavailable')
    return archives[0]


def fetch_verified_baseline(repo, dest, runner, urlopen, pinned_reader=None):
    """完整证据链；成功后返回 (身份, 受保护指纹, 来源, 域名是否传输失败)。

    任何一环失败抛带原因码的 PreflightError。首次采样选定来源后，归档前后两次读取
    必须用同一来源且身份一致；绝不因第二次读取失败而切换来源。
    """
    identity, source, domain_failed = _first_identity(urlopen, pinned_reader)
    run_id = verify_run_metadata(
        gh_json(['gh', 'api', 'repos/%s/actions/runs/%s/attempts/%s' %
                 (repo, *identity['run'].split('-'))], runner),
        repo, identity)
    find_artifact(
        gh_json(['gh', 'api', 'repos/%s/actions/runs/%s/artifacts?per_page=100' % (repo, run_id)], runner),
        identity['run'])
    archive = download_baseline(run_id, identity, repo, dest, runner)
    wanted, dir_keys, manifest = read_release_archive(archive)
    if (not isinstance(manifest, dict) or manifest.get('commit') != identity['commit']
            or manifest.get('run') != identity['run']):
        raise PreflightError('manifest-mismatch')
    if _read_source_identity(source, urlopen, pinned_reader) != identity:
        raise PreflightError('version-unavailable')
    return identity, baseline_fingerprints(wanted, dir_keys), source, domain_failed


def unknown_scope():
    return {'status': 'unknown', 'count': None, 'registrySource': None, 'businessSource': None}


def source_scope(event, repo, pr_number, before_sha, runner):
    """仅在本地读取本次文件范围。PR 只比较合并结果与第一父提交；不输出任意文件名。"""
    unknown = unknown_scope()
    try:
        if event == 'pull_request' and pr_number:
            if runner(['git', 'rev-parse', '--verify', 'HEAD^2'], timeout=10, capture_output=True).returncode:
                return unknown
            base = 'HEAD^1'
        elif (event == 'push' and isinstance(before_sha, str) and COMMIT_SHAPE.match(before_sha)
              and set(before_sha) != {'0'}):
            if runner(['git', 'merge-base', '--is-ancestor', before_sha, 'HEAD'],
                      timeout=15, capture_output=True).returncode:
                return unknown
            base = before_sha
        else:
            return unknown
        result = runner(['git', 'diff', '--no-renames', '--name-only', '-z', base, 'HEAD'],
                        timeout=15, capture_output=True)
        if result.returncode or len(result.stdout) > 1024 * 1024:
            return unknown
        paths = result.stdout.decode('utf-8').split('\x00')
        if paths.pop() or len(paths) > 5000:
            return unknown
        if any(not p or p.startswith('/') or '..' in PurePosixPath(p).parts for p in paths):
            return unknown
        return {'status': 'ok', 'count': len(paths),
                'registrySource': 'src/studentHost/registry.ts' in paths,
                'businessSource': any(p.startswith('src/db/') for p in paths)}
    except Exception:
        return unknown


LIMITATIONS = [
    '预检只读、仅提示；无权替代服务器的最终独立比较，服务器继续执行原有 check_migrations。',
    '只覆盖 dist/db 与 dist/studentHost/registry.js；藏在其他入口的迁移不在预检与保护范围内，仍靠代码审查。',
    '合成演练通过不代表授权；业务库变化、未覆盖的变更、不兼容操作必须单独列明并单独审批。',
    '基准不可用（身份漂移、下载失败、产物缺失/过期、手工版无对应包、不安全归档）一律未知，不宣称放行。',
]


def build_report(identity, baseline, current, scope, source='public-domain', domain_failed=False):
    """纯函数：证据齐全时给出结论；identity 为 None 表示基准不可用 → unknown。

    source 标明线上基准来源（public-domain / pinned-origin）。固定源站兜底成功时，
    公开域名不可达作为单独证据保留（domainVersion），不改变状态词汇与 reviewKey。
    """
    report = {
        'schema': 'sel-migration-preflight/v1',
        'advisory': True,
        'generatedAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
        'baseline': None,
        'baselineSource': None,
        'status': 'unknown',
        'reason': None,
        'protected': None,
        'sourceScope': scope,
        'limitations': LIMITATIONS,
    }
    if identity is None:
        return report
    delta = compare_protected(baseline, current)
    report['baseline'] = {'commit': identity['commit'], 'run': identity['run'], 'verified': True}
    report['baselineSource'] = source
    if source == 'pinned-origin':
        # 源站版本已核对，但学生域名本次不可达：单列待核实，绝不表述为学生已可用。
        report['domainVersion'] = 'unavailable' if domain_failed else 'unknown'
    digest = sha256_hex(json.dumps(current, sort_keys=True, separators=(',', ':')).encode())
    report['protected'] = dict(delta, reviewKey=review_key(identity, delta),
                               candidate=current, baseline=baseline, candidateSha256=digest)
    report['status'] = 'protected-changed' if delta['categories'] else 'unchanged'
    return report


def unknown_report(reason, scope):
    report = build_report(None, None, None, scope)
    report['reason'] = reason if reason in REASONS else 'internal-error'
    return report


def render_summary(report):
    lines = ['## 迁移预检（仅提示，不阻断）', '']
    if report.get('candidateRun'):
        lines.append('候选来自 PR 的合并构建，按外部输入处理。PR head `%s`，CI `%s`，不能作为授权依据。'
                     % (report['candidateHead'][:12], report['candidateRun']))
    status = report['status']
    if status == 'unknown':
        lines.append('**结论：未知**（原因码 `%s`）。证据缺失，不宣称可以放行。' % report['reason'])
    elif status == 'unchanged':
        lines.append('**结论：受保护产物与已验证线上一致**，本次按现有自动发布流程处理。')
    else:
        lines.append('**结论：受保护产物相对线上有累积差异**（含尚未发布的历史积压），自动发布将被服务器迁移保护拒绝。')
    baseline = report['baseline']
    if baseline:
        lines.append('')
        lines.append('- 线上基准（已验证）：commit `%s`，run `%s`' % (baseline['commit'][:12], baseline['run']))
        if report.get('baselineSource') == 'pinned-origin':
            lines.append('  - 来源：固定源站入口（仓库固定证书只读核对）。公开学生域名本次不可达，已单列；'
                         '源站版本一致不代表学生域名已可访问，域名可访问性仍待核实。')
    protected = report['protected']
    if protected:
        lines.append('- 处理路由：')
        if not protected['categories']:
            lines.append('  - 自动：走现有发布流程（服务器仍做最终比较）。')
        if protected['categories'] == ['account-registry']:
            lines.append('  - 共用一次人工处理：仅账号注册表产物变化。同一线上来源 + 同一 reviewKey 的多个 PR'
                         ' 可共用一份风险复核；实际执行另绑唯一目标 SHA、run、包校验和。')
        if 'business-db' in protected['categories']:
            lines.append('  - 单独审批：业务库（dist/db）产物变化，须单独迁移验收，不能并入账号库复核。')
        lines.append('- reviewKey：`%s`' % protected['reviewKey'])
        for location in protected['baselineMissing']:
            lines.append('  - 基准缺失 `%s`（服务器对缺失基准一律按需要人工发布处理）' % location)
        for kind, label in (('added', '新增'), ('removed', '删除'), ('changed', '修改')):
            for item in protected[kind]:
                display = item['location'] if item['location'] == PROTECTED_FILE \
                    else item['location'] + '/' + item['path']
                lines.append('  - %s `%s` → `%s`' % (label, display, item['sha256'][:12]))
    scope = report['sourceScope']
    lines.append('')
    if scope['status'] == 'ok':
        lines.append('- 本次源文件范围（仅参考，不代表产物差异）：%d 个文件；账号库源码改动：%s；业务库源码改动：%s。'
                     % (scope['count'], '是' if scope['registrySource'] else '否',
                        '是' if scope['businessSource'] else '否'))
        if not scope['registrySource'] and not scope['businessSource'] and status == 'protected-changed':
            lines.append('  - 本次未直接改动数据库源码。检查未上线的历史变更、编译配置和间接影响。相同差异可复用复核依据。')
    else:
        lines.append('- 本次源文件范围：未知（不影响上面的产物累计差异结论）。')
    lines.append('')
    lines.append('> 预检无权替代服务器的最终比较；命中保护、未知、超时都只作提示，不阻断原 CI，不新增必需检查。')
    return '\n'.join(lines) + '\n'


# PR 的构建产物永远是外部输入。可信 job 仅将一份有界指纹清单当数据读。
CANDIDATE_LIMIT = 64 * 1024


def require_candidate(valid):
    if not valid:
        raise PreflightError('candidate-unavailable')


def unique_fields(pairs):
    require_candidate(len(dict(pairs)) == len(pairs))
    return dict(pairs)


def validate_candidate(data, run, head):
    require_candidate(RUN_SHAPE.fullmatch(run) and COMMIT_SHAPE.fullmatch(head))
    require_candidate(isinstance(data, dict) and set(data) == {'schema', 'run', 'head', 'scope', 'protected'}
                      and data['schema'] == 'sel-candidate/v1' and data['run'] == run and data['head'] == head)
    scope = data['scope']
    require_candidate(isinstance(scope, dict) and set(scope) == {'status', 'count', 'registrySource', 'businessSource'})
    if scope['status'] == 'ok':
        require_candidate(type(scope['count']) is int and 0 <= scope['count'] <= 5000
                          and type(scope['registrySource']) is bool and type(scope['businessSource']) is bool)
    else:
        require_candidate(scope == unknown_scope())
    current = data['protected']
    require_candidate(isinstance(current, dict) and set(current) == {PROTECTED_DIR, PROTECTED_FILE})
    for location, files in current.items():
        if files is None:
            continue
        require_candidate(isinstance(files, dict) and len(files) <= 512)
        if location == PROTECTED_FILE:
            require_candidate(set(files) == {'registry.js'})
        for key, digest in files.items():
            require_candidate(FILE_PATH.fullmatch(key) and not {'', '.', '..'}.intersection(key.split('/'))
                              and isinstance(digest, str) and re.fullmatch(r'[0-9a-f]{64}', digest))
    return current, scope


def read_candidate(repo, run, head, runner):
    require_candidate(repo == REPOSITORY and RUN_SHAPE.fullmatch(run) and COMMIT_SHAPE.fullmatch(head))
    listing = gh_json(['gh', 'api', 'repos/%s/actions/runs/%s/artifacts?per_page=100' %
                       (repo, run.split('-')[0])], runner)
    found = [item for item in listing['artifacts'] if item['name'] == 'sel-candidate-' + run]
    require_candidate(len(found) == 1)
    item = found[0]
    require_candidate(item['expired'] is False and type(item['id']) is int and item['id'] > 0
                      and type(item['size_in_bytes']) is int and 0 < item['size_in_bytes'] <= CANDIDATE_LIMIT)
    # 只读本次 CI 运行中指定 attempt 的产物。校验 GitHub 记录的大小和 SHA，不解压到文件系统。
    result = runner(['gh', 'api', 'repos/%s/actions/artifacts/%d/zip' % (repo, item['id'])],
                    timeout=30, capture_output=True)
    require_candidate(result.returncode == 0 and len(result.stdout) == item['size_in_bytes']
                      and item['digest'] == 'sha256:' + sha256_hex(result.stdout))
    with zipfile.ZipFile(io.BytesIO(result.stdout)) as archive:
        require_candidate(len(archive.infolist()) == 1)
        entry = archive.infolist()[0]
        require_candidate(entry.orig_filename == 'fingerprints.json' and not entry.is_dir()
                          and entry.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
                          and 0 < entry.file_size <= CANDIDATE_LIMIT
                          and stat.S_IFMT(entry.external_attr >> 16) in (0, stat.S_IFREG))
        with archive.open(entry) as stream:
            raw = stream.read(CANDIDATE_LIMIT + 1)
            require_candidate(len(raw) == entry.file_size)
    return validate_candidate(json.loads(raw.decode('utf-8'), object_pairs_hook=unique_fields), run, head)


def compare_candidate(repo, run, head, runner, urlopen, pinned_reader=None):
    try:
        current, scope = read_candidate(repo, run, head, runner)
    except Exception:
        return unknown_report('candidate-unavailable', unknown_scope())
    report = compare_online(repo, current, scope, runner, urlopen, pinned_reader)
    report.update(candidateRun=run, candidateHead=head)
    return report


def compare_online(repo, current, scope, runner, urlopen, pinned_reader=None):
    try:
        with tempfile.TemporaryDirectory(prefix='sel-preflight-') as tmp:
            identity, baseline, source, domain_failed = fetch_verified_baseline(
                repo, Path(tmp), runner, urlopen, pinned_reader)
        return build_report(identity, baseline, current, scope, source, domain_failed)
    except PreflightError as error:
        return unknown_report(error.reason, scope)
    except Exception:
        return unknown_report('internal-error', scope)



def run_preflight(dist_root, repo, event, pr_number, before_sha, runner, urlopen, pinned_reader=None):
    """可注入 runner/urlopen/固定源站读取器的主流程：任何失败都收敛为 unknown，绝不抛出。

    pinned_reader 缺省为 None：未提供固定源站读取器时退回「仅域名」口径（离线测试不触网）。
    """
    scope = source_scope(event, repo, pr_number, before_sha, runner)
    try:
        if repo != REPOSITORY:
            raise PreflightError('run-unverified')
        if not dist_root.is_dir():
            raise PreflightError('dist-missing')
        current = protected_fingerprints(dist_root)
        return compare_online(repo, current, scope, runner, urlopen, pinned_reader)
    except PreflightError as error:
        return unknown_report(error.reason, scope)
    except Exception:
        return unknown_report('internal-error', scope)


def main(argv=None):
    parser = argparse.ArgumentParser(description='迁移预检（仅提示）')
    parser.add_argument('--dist', default='dist')
    parser.add_argument('--output', help='机器可读 JSON 报告输出路径')
    parser.add_argument('--summary', help='追加 Markdown 摘要的文件（如 GITHUB_STEP_SUMMARY）')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--export-candidate')
    mode.add_argument('--compare-candidate', action='store_true')
    args = parser.parse_args(argv)
    repo = os.environ.get('GITHUB_REPOSITORY', '')
    event = os.environ.get('GITHUB_EVENT_NAME', '')
    pr = os.environ.get('SEL_PREFLIGHT_PR', '')
    before = os.environ.get('SEL_PREFLIGHT_BEFORE', '')
    run = os.environ.get('SEL_CANDIDATE_RUN', '')
    head = os.environ.get('SEL_CANDIDATE_HEAD', '')
    if args.export_candidate:
        try:
            dist = Path(args.dist)
            require_candidate(dist.is_dir())
            data = {'schema': 'sel-candidate/v1', 'run': run, 'head': head,
                    'scope': source_scope(event, repo, pr, before, subprocess.run),
                    'protected': protected_fingerprints(dist)}
            validate_candidate(data, run, head)
            raw = json.dumps(data, separators=(',', ':')).encode()
            require_candidate(len(raw) <= CANDIDATE_LIMIT)
            with open(args.export_candidate, 'xb') as output:
                output.write(raw)
            if args.summary:
                with open(args.summary, 'a', encoding='utf-8') as handle:
                    handle.write('已生成候选指纹。基准待核对，请查看本次 CI 完成后的 Migration advisory。\\n')
            return 0
        except Exception:
            print('候选指纹不可用，预检结论未知。')
            return 1
    if event == 'pull_request':
        report = unknown_report('candidate-unavailable', unknown_scope())
    elif args.compare_candidate:
        report = compare_candidate(repo, run, head, subprocess.run, public_get, _pinned_reader())
    else:
        report = run_preflight(Path(args.dist), repo, event, pr, before, subprocess.run, public_get, _pinned_reader())
    text = json.dumps(report, ensure_ascii=False, indent=2)
    if args.output:
        Path(args.output).write_text(text + '\n', encoding='utf-8')
    if args.summary:
        with open(args.summary, 'a', encoding='utf-8') as handle:
            handle.write(render_summary(report))
    # 只输出自己生成的报告；不输出任何原始响应、错误文本或令牌。
    print('SEL_MIGRATION_PREFLIGHT ' + json.dumps(report, ensure_ascii=True, separators=(',', ':')))
    return 0


if __name__ == '__main__':
    sys.exit(main())

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const LISTING_PATH = 'public/vpm.json';
const REDIRECTS_PATH = 'public/_redirects';
const MANIFEST_PATH = 'package.json';
const PACKAGE_PREFIX = 'jp.ecto0310.';
const GITHUB_URL = 'https://github.com';
const VERSION_PLACEHOLDER = ':version';

const REPOSITORY_PATTERN = /^ecto0310\/[a-zA-Z0-9._-]+$/;
const PROJECT_PATTERN = /^[a-z0-9][a-z0-9.-]*$/;
const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?<stage>beta)\.(?:0|[1-9]\d*))?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;

const BOT_CONFIG = [
  '-c', 'user.name=github-actions[bot]',
  '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com',
] as const;
const PUSH_REF = 'HEAD:main';
const MAX_PUSH_ATTEMPTS = 4;

type Release = {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  assets: { name: string }[];
};

type Manifest = { name: string; version: string };
type Entry = Manifest & { url: string; documentationUrl: string; zipSHA256: string };
type Listing = {
  url: string;
  packages: Record<string, { versions: Record<string, Entry> }>;
};
type UpdateRequest = { repo: string; version: string; tag: string; prerelease: boolean };
type PackageAsset = { filename: string; name: string; downloadPath: string };
type PackageData = { manifest: Manifest; zipSHA256: string };

/**
 * Actions の入力を検証し、v なしのバージョンから検索対象のタグを決める。
 *
 * @return {UpdateRequest} 配布元、バージョン、タグ名、ベータ版かどうかを含む検証済みの更新要求。
 */
function readRequest(): UpdateRequest {
  const repo = process.env.REPO ?? '';
  const version = process.env.VERSION ?? '';
  assert(REPOSITORY_PATTERN.test(repo), 'Invalid repository');
  const match = VERSION_PATTERN.exec(version);
  assert(match, 'Expected an exact version without v, e.g. 0.1.0 or 0.1.0-beta.1');
  return { repo, version, tag: `v${version}`, prerelease: Boolean(match.groups?.stage) };
}

/**
 * 指定タグの公開済みリリースを取得し、ベータ表記と GitHub の公開区分の一致を確認する。
 *
 * @param {UpdateRequest} request - 検索するリリースの指定。
 * @param {string} request.repo - GitHub の owner/repository。
 * @param {string} request.tag - v を含むタグ名。
 * @param {boolean} request.prerelease - ベータ版を取得する場合は true。
 * @return {Release} タグと公開区分が一致した GitHub リリース。
 */
function fetchRelease({ repo, tag, prerelease }: UpdateRequest): Release {
  const json = execFileSync('gh', ['api', `repos/${repo}/releases/tags/${tag}`], { encoding: 'utf8' });
  const release: Release = JSON.parse(json);
  assert.equal(release.tag_name, tag, 'Unexpected release tag');
  assert(!release.draft, 'Draft releases cannot be listed');
  assert.equal(release.prerelease, prerelease, 'Unexpected prerelease status');
  return release;
}

/**
 * 配布 ZIP を一つに絞り、ダウンロード前に配布元とパッケージ ID の組を検証する。
 * public/_redirects の転送ルールを登録情報として使う。
 *
 * @param {UpdateRequest} request - 配布元と対象バージョンの指定。
 * @param {string} request.repo - 転送ルールと照合する GitHub リポジトリ。
 * @param {string} request.tag - ZIP のファイル名に含まれるタグ名。
 * @param {string} request.version - 配布パスに埋め込む v なしのバージョン。
 * @param {Release} release - 配布ファイルを検索する公開済みリリース。
 * @return {PackageAsset} ZIP 名、パッケージ ID、バージョンを含む配布パス。
 */
function resolveAsset({ repo, tag, version }: UpdateRequest, release: Release): PackageAsset {
  const suffix = `-${tag}.zip`;
  const assets = release.assets.filter(({ name }) =>
    name.startsWith(PACKAGE_PREFIX) && name.endsWith(suffix));
  assert.equal(assets.length, 1, 'Expected one package ZIP');

  const filename = assets[0].name;
  const name = filename.slice(0, -suffix.length);
  const project = name.slice(PACKAGE_PREFIX.length);
  assert(PROJECT_PATTERN.test(project), 'Invalid package ID');

  const tagPattern = `v${VERSION_PLACEHOLDER}`;
  const path = `/${project}/package-${tagPattern}.zip`;
  const rule = `${path} ${GITHUB_URL}/${repo}/releases/download/${tagPattern}/${name}-${tagPattern}.zip 302`;
  const redirects = readFileSync(REDIRECTS_PATH, 'utf8').split(/\r?\n/);
  assert(redirects.includes(rule), 'Unregistered package or repository');
  return { filename, name, downloadPath: path.replace(VERSION_PLACEHOLDER, version) };
}

/**
 * ZIP をストリームで読み、配布ファイル全体の SHA-256 を16進文字列で返す。
 *
 * @param {string} zip - ローカルの ZIP ファイルのパス。
 * @return {Promise<string>} 小文字の16進数で表した64文字のハッシュ値。
 */
async function sha256(zip: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(zip)) hash.update(chunk);
  return hash.digest('hex');
}

/**
 * 一時ディレクトリに ZIP を取得し、ルートの package.json をファイル名とタグに照合する。
 * 検証やハッシュ計算に失敗した場合も一時ファイルを削除する。
 *
 * @param {UpdateRequest} request - ダウンロード元と照合対象のバージョン。
 * @param {PackageAsset} asset - 転送ルールに登録された配布ファイル。
 * @return {Promise<PackageData>} 検証済みのマニフェストと ZIP の SHA-256。
 */
async function downloadPackage(request: UpdateRequest, asset: PackageAsset): Promise<PackageData> {
  const work = mkdtempSync(join(tmpdir(), 'vpm-'));
  try {
    const zip = join(work, asset.filename);
    execFileSync('gh', [
      'release', 'download', request.tag, '--repo', request.repo,
      '--pattern', asset.filename, '--output', zip,
    ]);
    const json = execFileSync('unzip', ['-p', zip, MANIFEST_PATH], { encoding: 'utf8' });
    const manifest: Manifest = JSON.parse(json);
    assert.equal(manifest.name, asset.name, 'ZIP and package ID do not match');
    assert.equal(manifest.version, request.version, 'Tag and package version do not match');
    return { manifest, zipSHA256: await sha256(zip) };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * ほかのパッケージと過去のバージョンを保持し、対象の1件だけを追加または更新する。
 *
 * @param {string} repo - ドキュメントのリンク先となる GitHub の owner/repository。
 * @param {string} downloadPath - 配布サイトのルートから始まる ZIP のパス。
 * @param {PackageData} data - ZIP から取得した登録情報。
 * @param {Manifest} data.manifest - 登録先の ID とバージョンを含む package.json の内容。
 * @param {string} data.zipSHA256 - ZIP 全体の SHA-256。
 * @return {void} 更新結果は public/vpm.json に書き込む。
 */
function updateListing(repo: string, downloadPath: string, { manifest, zipSHA256 }: PackageData): void {
  const listing: Listing = JSON.parse(readFileSync(LISTING_PATH, 'utf8'));
  const pkg = listing.packages[manifest.name] ??= { versions: {} };
  const existing = pkg.versions[manifest.version];
  assert(!existing || existing.zipSHA256 === zipSHA256, 'Conflicting ZIP for the same version');
  pkg.versions[manifest.version] = {
    ...manifest,
    url: new URL(downloadPath, listing.url).href,
    documentationUrl: `${GITHUB_URL}/${repo}`,
    zipSHA256,
  };
  writeFileSync(LISTING_PATH, JSON.stringify(listing, null, 2) + '\n');
}

/**
 * Git の標準出力を返し、コマンドが失敗したら処理を中断する。
 *
 * @param {...string} args - Git に渡すサブコマンドと引数。
 * @return {string} 前後の空白と改行を除いた標準出力。
 */
function git(...args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

/**
 * 通常の push が競合した場合のみ、新しい main から一覧の更新をやり直す。
 * @param {UpdateRequest} request - 対象のリポジトリとバージョン。
 * @param {Release} release - 公開済みのリリース情報。
 * @param {PackageData} data - 検証済み ZIP の内容。再試行時も同じものを使う。
 * @return {void} 他の更新が同じ内容を登録済みなら追加のコミットを行わない。
 */
function pushListing(request: UpdateRequest, release: Release, data: PackageData): void {
  for (let attempt = 1; attempt <= MAX_PUSH_ATTEMPTS; attempt++) {
    const base = git('rev-parse', 'HEAD');
    const asset = resolveAsset(request, release);
    updateListing(request.repo, asset.downloadPath, data);
    if (!git('diff', '--name-only', 'HEAD', '--', LISTING_PATH)) {
      console.log('VPM listing is already up to date.');
      return;
    }
    const message = `[chore] ${asset.name} ${request.tag} の配布情報を更新`;
    git(...BOT_CONFIG, 'commit', '-m', message, '--', LISTING_PATH);
    const result = spawnSync('git', ['push', '--porcelain', 'origin', PUSH_REF], {
      encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' },
    });
    if (result.error) throw result.error;
    if (result.status === 0) return;

    const conflict = /\[rejected\] \((fetch first|non-fast-forward)\)/.test(result.stdout) ||
      /\[remote rejected\] \(failed to update ref\)/.test(result.stdout);
    if (!conflict || attempt === MAX_PUSH_ATTEMPTS) {
      throw new Error(result.stderr + result.stdout);
    }
    git('fetch', '--no-tags', 'origin', 'refs/heads/main');
    const latest = git('rev-parse', 'FETCH_HEAD');
    assert.notEqual(latest, base, 'Remote main did not advance');
    git('merge-base', '--is-ancestor', base, latest);
    git('switch', '--detach', latest);
    console.log(`Remote main advanced. Retrying update (${attempt + 1}/${MAX_PUSH_ATTEMPTS}).`);
  }
}

/**
 * 指定されたリリースの検証がすべて完了してから、VPM 一覧を更新して公開する。
 *
 * @return {Promise<void>} 一覧の更新と必要な push が完了すると解決する。
 */
async function main(): Promise<void> {
  const request = readRequest();
  const release = fetchRelease(request);
  const asset = resolveAsset(request, release);
  const data = await downloadPackage(request, asset);
  pushListing(request, release, data);
}

await main();

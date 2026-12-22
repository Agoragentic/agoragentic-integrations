import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildRepositoryRenamePreflight,
  renderRepositoryRenamePreflight,
  verifyRepositoryRenamePreflight,
} from '../scripts/generate-repository-rename-preflight.mjs';

const repositorySlug = ['rhein1', 'agoragentic-integrations'].join('/');
const canonicalSlug = ['Agoragentic', 'agoragentic-integrations'].join('/');
const manifest = { version: '9.9.9', updated_at: '2026-08-20' };

test('committed repository rename preflight matches tracked references', () => {
  const result = verifyRepositoryRenamePreflight();
  assert.equal(result.ok, true);
  assert.equal(result.report.safe_to_rename, false);
  assert.equal(result.report.target_repository, null);
});

test('preflight classifies action, raw URL, installer, and package references', () => {
  const report = buildRepositoryRenamePreflight({
    manifest,
    legacySlug: repositorySlug,
    files: [
      { path: '.github/workflows/reuse.yml', text: `uses: ${repositorySlug}/.github/actions/check@main\n` },
      { path: 'docs/raw.md', text: `https://raw.githubusercontent.com/${repositorySlug}/main/file.json\n` },
      { path: 'README.md', text: `git clone https://github.com/${repositorySlug}.git\n` },
      { path: 'package.json', text: `{"repository":"https://github.com/${repositorySlug}"}\n` },
    ],
  });

  assert.equal(report.summary.file_count, 4);
  assert.equal(report.reusable_action_references.length, 1);
  assert.equal(report.raw_content_urls.length, 1);
  assert.equal(report.summary.category_file_counts.reusable_action, 1);
  assert.equal(report.summary.category_file_counts.raw_content_url, 1);
  assert.equal(report.summary.category_file_counts.installer_or_clone, 1);
  assert.equal(report.summary.category_file_counts.package_registry_metadata, 1);
  assert.equal(report.summary.canonical_occurrence_count, 0);
  assert.equal(report.summary.legacy_occurrence_count, 4);
  assert.equal(report.files.every((file) => file.repository_occurrences.canonical === 0), true);
});

test('preflight retains canonical and legacy references separately', () => {
  const report = buildRepositoryRenamePreflight({
    manifest,
    files: [
      { path: 'README.md', text: `canonical https://github.com/${canonicalSlug} legacy https://github.com/${repositorySlug}\n` },
    ],
  });

  assert.equal(report.source_repository, canonicalSlug);
  assert.equal(report.legacy_repository, repositorySlug);
  assert.equal(report.summary.canonical_occurrence_count, 1);
  assert.equal(report.summary.legacy_occurrence_count, 1);
  assert.deepEqual(report.files[0].repository_occurrences, { canonical: 1, legacy: 1 });
  assert.match(renderRepositoryRenamePreflight(report), /canonical \*\*1\*\*, legacy \*\*1\*\*/);
});

test('preflight excludes generated inventory self-references', () => {
  const report = buildRepositoryRenamePreflight({
    manifest,
    files: [
      { path: 'docs/repository-rename-preflight.json', text: `${canonicalSlug} ${repositorySlug}\n` },
      { path: 'docs/notes.md', text: `${canonicalSlug} ${repositorySlug}\n` },
    ],
  });

  assert.equal(report.summary.file_count, 1);
  assert.equal(report.summary.canonical_occurrence_count, 1);
  assert.equal(report.summary.legacy_occurrence_count, 1);
  assert.equal(report.files[0].path, 'docs/notes.md');
});

test('preflight remains a non-authorizing migration packet', () => {
  const report = buildRepositoryRenamePreflight({ manifest, repositorySlug, files: [] });
  const markdown = renderRepositoryRenamePreflight(report);
  assert.equal(report.safe_to_rename, false);
  assert.equal(report.target_repository, null);
  assert.match(markdown, /No repository rename has been executed or authorized/);
  assert.match(markdown, /## Rollback/);
});

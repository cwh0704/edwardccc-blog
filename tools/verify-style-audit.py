#!/usr/bin/env python3
"""Verify all 204 article invariants, including posts left unchanged by style review."""
import argparse
import hashlib
import importlib.util
import json
import pathlib

ROOT = pathlib.Path(__file__).resolve().parent.parent
AUDIT = ROOT / 'tools/style-audit'


def module(name, file):
    spec = importlib.util.spec_from_file_location(name, file)
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--before', action='store_true')
    args = ap.parse_args()
    prep = module('prep', ROOT / 'tools/prepare-style-audit.py')
    lint = module('lint', ROOT / 'tools/lint-posts.py')
    baseline = json.loads((AUDIT / 'baseline.json').read_text())['posts']
    changes = {}
    approved_removals = {}
    if not args.before:
        applied = json.loads((AUDIT / 'applied.json').read_text())
        assert applied['status'] == 'applied' and applied['reviewed_posts'] == 204
        changes = {row['slug']: row for row in applied['posts']}
        if applied.get('technical_manifest'):
            path = ROOT / applied['technical_manifest']
            content = path.read_text(encoding='utf-8')
            assert hashlib.sha256(content.encode()).hexdigest() == applied['technical_manifest_sha256']
            approved_removals = json.loads(content).get('inline_code_removals', {})
    failures, metrics = [], []
    for row in baseline:
        path = ROOT / 'source/_posts' / (row['slug'] + '.md')
        text = path.read_text(encoding='utf-8')
        expected = changes.get(row['slug'], {}).get('after_sha256', row['file_sha256'])
        if hashlib.sha256(text.encode('utf-8')).hexdigest() != expected:
            failures.append({'slug': row['slug'], 'error': 'source is not the validated version'})
        expected_protected = dict(row['protected'])
        expected_protected['inline_code'] = list(row['protected']['inline_code'])
        for token in approved_removals.get(row['slug'], []):
            assert token in expected_protected['inline_code'], 'invalid recorded inline removal'
            expected_protected['inline_code'].remove(token)
        if prep.protected(text) != expected_protected:
            failures.append({'slug': row['slug'], 'error': 'protected technical material changed without approval'})
        errors, warnings, _, values = lint.audit_post(path, True)
        if errors or warnings:
            failures.append({'slug': row['slug'], 'errors': errors, 'warnings': warnings})
        metrics.append({'slug': row['slug'], 'hanzi': values['hanzi'], 'max_para': values['max_para']})
    assert len(metrics) == 204
    report = {'stage': 'before' if args.before else 'after', 'checked_posts': len(metrics),
              'changed_posts': len(changes), 'protected_failures': failures,
              'approved_inline_removals': approved_removals,
              'min_hanzi': min(row['hanzi'] for row in metrics),
              'max_para': max(row['max_para'] for row in metrics), 'posts': metrics}
    (AUDIT / ('verified-before.json' if args.before else 'verified-after.json')).write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(json.dumps({key: value for key, value in report.items() if key != 'posts'}, ensure_ascii=False, indent=2))
    raise SystemExit(bool(failures))


if __name__ == '__main__':
    main()

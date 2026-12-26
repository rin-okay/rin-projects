import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import self_update as u


def archive(extra=None, bad=None, omit=None):
    out = io.BytesIO()
    with zipfile.ZipFile(out, 'w') as z:
        for name in u.REQUIRED:
            if name != omit:
                z.writestr('repo/forge-lan-controller/'+name,
                           '!!!' if name == bad else 'pass')
        for name, content in (extra or {}).items():
            z.writestr('repo/forge-lan-controller/'+name, content)
        z.writestr('repo/forge-timeline/app.js', 'unrelated')
    return out.getvalue()


class SelfUpdateTests(unittest.TestCase):
    def setUp(self):
        t = tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.root = Path(t.name)
        (self.root/'config.json').write_text('local config')
        (self.root/'data').mkdir()
        (self.root/'data'/'keep').write_text('local state')
        (self.root/'controller.py').write_text('old = True')

    def check(self, sha='a', **kwargs):
        with patch.object(u, 'fetch', side_effect=[
            json.dumps({'object': {'sha': sha*40}}).encode(), archive(**kwargs)]) as f:
            result = u.check(self.root)
            return result, f.call_count

    def test_install_pinned_and_keep_config_and_data(self):
        (result, reload_source), count = self.check(extra={
            'config.json':'do not copy', 'data/keep':'do not copy',
            'static/extra.js':'new asset'})
        self.assertIn('Updated', result)
        self.assertTrue(reload_source)
        self.assertEqual(count, 2)
        self.assertEqual((self.root/'config.json').read_text(), 'local config')
        self.assertEqual((self.root/'data/keep').read_text(), 'local state')
        self.assertEqual((self.root/'static/extra.js').read_text(), 'new asset')
        self.assertEqual((self.root/u.BACKUP/'controller.py').read_text(), 'old = True')
        self.assertEqual((self.root/u.REVISION).read_text().strip(), 'a'*40)
        self.assertFalse((self.root/u.BACKUP/u.PENDING).exists())
        self.assertEqual(self.check()[1], 1)

    def test_offline_and_bad_archives_leave_installed_tree(self):
        self.check()
        for opts in ({'bad':'controller.py'}, {'omit':'winjob.py'},
                     {'extra':{'static/../escape.py':'pass'}},
                     {'extra':{'extra.py':'import nonexistent_rin_dependency\n',
                               'static/x.js':'ok'}, 'omit':'controller.py'}):
            self.assertIn('Using installed', self.check('b',**opts)[0][0])
        with patch.object(u, 'fetch', side_effect=OSError('offline')):
            self.assertIn('Using installed', u.check(self.root)[0])
        self.assertEqual((self.root/u.REVISION).read_text().strip(), 'a'*40)

    def test_import_preflight(self):
        files = u.archive_files(archive())
        files['controller.py'] = b'import nonexistent_rin_dependency'
        with self.assertRaises(ValueError):
            u.preflight(files)
        self.assertEqual((self.root/'controller.py').read_text(), 'old = True')

    def test_failed_swap_rollback(self):
        self.check()
        atomic = u.atomic
        failed = False
        def fail(path, content):
            nonlocal failed
            if path == self.root/'static/index.html' and not failed:
                failed = True
                raise OSError('test failure')
            return atomic(path, content)
        # force the file to be different on disk so the swap tries it.
        (self.root/'static/index.html').write_text('old custom')
        with patch.object(u, 'atomic', side_effect=fail):
            self.assertIn('Using installed', self.check('b', extra={'static/new.js':'new'})[0][0])
        self.assertTrue(failed)
        self.assertEqual((self.root/'static/index.html').read_text(), 'old custom')
        self.assertFalse((self.root/'static/new.js').exists())
        self.assertEqual((self.root/u.REVISION).read_text().strip(), 'a'*40)

    def test_interrupted_update_recovers_even_without_network(self):
        backup = self.root/u.BACKUP
        backup.mkdir()
        (backup/'controller.py').write_text('old = True')
        (backup/u.PENDING).write_text(json.dumps({'controller.py':True, 'new.py':False}))
        (self.root/'controller.py').write_text('new = True')
        (self.root/'new.py').write_text('pass')
        with patch.object(u, 'fetch', side_effect=OSError('offline')):
            status, reload_source = u.check(self.root)
        self.assertIn('Using installed', status)
        self.assertTrue(reload_source)
        self.assertEqual((self.root/'controller.py').read_text(), 'old = True')
        self.assertFalse((self.root/'new.py').exists())

    def test_linked_destination_is_not_modified(self):
        outside = self.root/'outside'
        outside.write_text('untouched')
        (self.root/'controller.py').unlink()
        try:
            (self.root/'controller.py').symlink_to(outside)
        except OSError:
            self.skipTest('symlinks unavailable')
        self.assertIn('Using installed', self.check()[0][0])
        self.assertEqual(outside.read_text(), 'untouched')


if __name__ == '__main__':
    unittest.main()

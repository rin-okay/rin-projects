import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import sys
import zipfile
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import timeline_update as u


def archive(bridge='pass', frontend='first', bad=None):
    data=io.BytesIO()
    with zipfile.ZipFile(data,'w') as z:
        for p in u.REQUIRED:
            z.writestr('repo/forge-timeline/'+p,bridge if p.endswith('.py') else frontend)
        z.writestr('repo/forge-mobile/unrelated.txt','not installed')
        if bad:z.writestr('repo/forge-timeline/'+bad,'bad')
    return data.getvalue()


class Updates(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.target=Path(self.tmp.name)/'extensions'/'forge-timeline'

    def apply(self,sha='a',bridge='pass',frontend='first',running=False,bad=None):
        with patch.object(u,'fetch',side_effect=[json.dumps({'object':{'sha':sha*40}}).encode(),
                                                archive(bridge,frontend,bad)]):
            return u.update(self.target,running)

    def test_bootstrap_and_update(self):
        self.assertIn('Updated',self.apply())
        self.assertFalse((self.target/'unrelated.txt').exists())
        self.assertIn('Updated',self.apply('b',frontend='new',running=True))
        self.assertEqual((self.target/'index.html').read_text(),'new')
        self.assertIn('waiting',self.apply('c',bridge='x=1',running=True))
        self.assertEqual((self.target/'scripts/rin_timeline.py').read_text(),'pass')
        self.assertIn('Updated',self.apply('c',bridge='x=1'))
        self.assertEqual((self.target/'scripts/rin_timeline.py').read_text(),'x=1')

    def test_offline_and_bad_archive(self):
        self.apply()
        with patch.object(u,'fetch',side_effect=OSError('offline')):
            self.assertIn('Using installed',u.update(self.target,False))
        self.assertIn('Using installed',self.apply('b',bad='../evil.py'))
        self.assertFalse((self.target.parent/'evil.py').exists())
        self.assertEqual((self.target/'.github-revision').read_text().strip(),'a'*40)

    def test_fresh_install_running_forge(self):
        with self.assertRaises(ValueError):self.apply(running=True)
        self.assertFalse(self.target.exists())




class ManagedUpdates(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name)
        self.extensions=self.root/'extensions'
        self.extensions.mkdir()
        self.lum=self.extensions/'forge-lum-experiment'
        self.lum.mkdir()
        (self.lum/'local.json').write_text('keep')

    def fake_zip(self, bad=False, overrides=None):
        data=io.BytesIO()
        files = {}
        for name,(source,required) in u.MANAGED.items():
            for p in required:
                files[source+'/'+p] = 'not valid python !!!' if bad and name=='forge-lum-experiment' else 'pass'
        files.update(overrides or {})
        with zipfile.ZipFile(data,'w') as z:
            for path,content in files.items():
                z.writestr('repo/'+path,content)
        return data.getvalue()

    def apply(self, sha='a', bad=False, include=True, running=False, overrides=None):
        with patch.object(u,'fetch',side_effect=[json.dumps({'object':{'sha':sha*40}}).encode(),self.fake_zip(bad,overrides)]) as fetch:
            result=u.update_managed(self.root,include,forge_running=running)
            return result, fetch.call_count

    def test_single_revision_preserve_local_and_skip_optional(self):
        result,count=self.apply()
        self.assertIn('Updated',result)
        self.assertEqual(count,2)
        self.assertEqual((self.lum/'local.json').read_text(),'keep')
        self.assertEqual((self.lum/'.github-revision').read_text().strip(),'a'*40)
        self.assertFalse((self.extensions/'forge-multi-hiresfix').exists())
        self.assertEqual(self.apply()[1],1)
        self.assertEqual(self.apply('b')[1],2)
        self.assertEqual((self.root/'.rin-extension-previous'/'forge-lum-experiment'/'.github-revision').read_text().strip(),'a'*40)

    def test_invalid_batch_and_offline_keep_revision(self):
        self.apply()
        self.assertIn('Using installed',self.apply('b',bad=True)[0])
        for name in ['forge-timeline','forge-lum-experiment']:
            self.assertEqual((self.extensions/name/'.github-revision').read_text().strip(),'a'*40)
        with patch.object(u,'fetch',side_effect=OSError('offline')):
            self.assertIn('Using installed',u.update_managed(self.root,True))

    def test_rollback_on_swap_failure(self):
        self.apply()
        rename=Path.rename
        def fail_one(path, dest):
            if path.parent.name=='staged' and path.name=='forge-lum-experiment':
                raise OSError('simulated swap failure')
            return rename(path,dest)
        with patch.object(Path,'rename',fail_one):
            self.assertIn('Using installed',self.apply('b')[0])
        for name in ['forge-timeline','forge-lum-experiment']:
            self.assertEqual((self.extensions/name/'.github-revision').read_text().strip(),'a'*40)

    def test_live_timeline_update_leaves_other_extensions_untouched(self):
        self.apply()
        target = self.extensions/'forge-timeline'
        (target/'local.json').write_text('keep')
        changes = {'forge-timeline/app.js':'new UI',
                   'forge-timeline/workflow.py':'x=1',
                   'forge-timeline/tests/probe.py':'x=2',
                   'extensions/forge-lum-experiment/lumex_core.py':'x=3'}
        result,count=self.apply('b',running=True,overrides=changes)
        self.assertIn('Updated',result)
        self.assertEqual(count,2)
        self.assertEqual((target/'app.js').read_text(),'new UI')
        self.assertEqual((target/'workflow.py').read_text(),'x=1')
        self.assertEqual((target/'local.json').read_text(),'keep')
        self.assertEqual((target/'.github-revision').read_text().strip(),'b'*40)
        self.assertEqual((self.lum/'lumex_core.py').read_text(),'pass')
        self.assertEqual((self.lum/'.github-revision').read_text().strip(),'a'*40)
        self.assertEqual(self.apply('b',running=True)[1],1)
        self.apply('b',overrides=changes)
        self.assertEqual((self.lum/'lumex_core.py').read_text(),'x=3')

    def test_live_native_changes_defer_entire_timeline_revision(self):
        self.apply()
        target = self.extensions/'forge-timeline'
        for path in ['scripts/rin_timeline.py','scripts/new_hook.py','preload.py',
                     'bridge_helper.py','style.css','javascript/native.js']:
            with self.subTest(path=path):
                changes = {'forge-timeline/'+path:'x=1','forge-timeline/app.js':'new UI'}
                before = {p.relative_to(target):p.read_bytes() for p in target.rglob('*') if p.is_file()}
                self.assertIn('restart Forge',self.apply('b',running=True,overrides=changes)[0])
                after = {p.relative_to(target):p.read_bytes() for p in target.rglob('*') if p.is_file()}
                self.assertEqual(after,before)
        self.assertIn('Updated',self.apply('b',overrides=changes)[0])
        self.assertEqual((target/'app.js').read_text(),'new UI')
        self.assertEqual((target/'javascript/native.js').read_text(),'x=1')

    def test_live_missing_install_requires_forge_restart(self):
        with self.assertRaisesRegex(ValueError,'Restart Forge first'):
            self.apply(running=True)
        self.assertFalse((self.extensions/'forge-timeline').exists())

    def test_live_bad_source_and_offline_preserve_version(self):
        self.apply()
        target=self.extensions/'forge-timeline'
        self.assertIn('Using installed',self.apply('b',running=True,
            overrides={'forge-timeline/workflow.py':'not valid python !'})[0])
        with patch.object(u,'fetch',side_effect=OSError('offline')):
            self.assertIn('Using installed',u.update_managed(self.root,True,forge_running=True))
        self.assertEqual((target/'.github-revision').read_text().strip(),'a'*40)

    def test_optional_update_without_timeline(self):
        result,count=self.apply(include=False)
        self.assertIn('Updated',result)
        self.assertFalse((self.extensions/'forge-timeline').exists())

if __name__=='__main__':unittest.main()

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

if __name__=='__main__':unittest.main()

import io
from pathlib import Path
import stat
import tempfile
import unittest
import zipfile
import sys
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from archives import Imports
from storage import Store,digest


def archive(entries):
    out=io.BytesIO()
    with zipfile.ZipFile(out,'w') as z:
        for path,data in entries:z.writestr(path,data)
    return out.getvalue()


class ZipTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        base=Path(self.temp.name).resolve();self.root=base/'files';self.root.mkdir()
        self.store=Store({'forge':str(self.root)},base/'backups')
        self.imports=Imports(self.store,base/'imports')

    def test_preview_apply_overwrite_backup(self):
        self.store.write('forge','extension.py',b'old',None)
        plan=self.imports.preview('forge','',archive([('repo/extension.py',b'new'),('repo/sub/a.txt',b'added')]),True)
        self.assertEqual(plan['replacements'],1)
        self.assertEqual((self.root/'extension.py').read_bytes(),b'old')
        with self.assertRaises(FileExistsError):self.imports.apply(plan['token'],False)
        self.imports.apply(plan['token'],True)
        self.assertEqual((self.root/'extension.py').read_bytes(),b'new')
        self.assertEqual((self.root/'sub/a.txt').read_bytes(),b'added')
        self.assertEqual(len(self.store.versions()),1)

    def test_paths_duplicates_and_collisions(self):
        for entries in [[('../outside',b'x')],[('C:/evil',b'x')],[('x:ads',b'x')],[('A',b'a'),('a',b'b')],[('a',b'x'),('a/b',b'x')]]:
            with self.subTest(entries=entries),self.assertRaises(ValueError):self.imports.preview('forge','',archive(entries))
        self.assertEqual(list(self.root.iterdir()),[])

    def test_links_and_zip_bomb(self):
        out=io.BytesIO()
        with zipfile.ZipFile(out,'w') as z:
            i=zipfile.ZipInfo('link');i.external_attr=(stat.S_IFLNK|0o777)<<16;z.writestr(i,'../outside')
        with self.assertRaises(ValueError):self.imports.preview('forge','',out.getvalue())
        out=io.BytesIO()
        with zipfile.ZipFile(out,'w',compression=zipfile.ZIP_DEFLATED) as z:z.writestr('bomb',b'0'*2*1024*1024)
        with self.assertRaises(ValueError):self.imports.preview('forge','',out.getvalue())

    def test_stale_preview(self):
        plan=self.imports.preview('forge','',archive([('a',b'new')]))
        self.store.write('forge','a',b'concurrent',None)
        with self.assertRaises(FileExistsError):self.imports.apply(plan['token'],True)
        self.assertEqual((self.root/'a').read_bytes(),b'concurrent')

    def test_directory_rename_delete_restore(self):
        (self.root/'old').mkdir();self.store.write('forge','old/a',b'value',None)
        self.store.mutate('rename_tree','forge','old',destination='new')
        self.assertTrue((self.root/'new/a').exists())
        self.store.mutate('delete_tree','forge','new')
        b=self.store.versions()[0];self.store.restore(b['id'],None)
        self.assertEqual((self.root/'new/a').read_bytes(),b'value')


if __name__=='__main__':unittest.main()

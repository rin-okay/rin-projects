import unittest
import sys
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from workflow import batches,replay
from test_sessions import api,C


class GroupedTests(unittest.TestCase):
    def setUp(self):
        self.ops=[]
        offset=0
        for i,(start,end) in enumerate([(0,2),(2,4),(4,6),(6,8),(4,9),(9,12),(12,15),(15,21)]):
            if i:
                self.ops.append(dict(type='event',effects=dict(index=i)))
            route=dict(points=list(range(start,end+1)),total=25,reset=i==4)
            self.ops.append(dict(type='segment',route=route,config=dict(C,steps=21,cfg_scale=1 if i<2 else 6),local=offset))
            offset+=end-start

    def test_all_pause_positions(self):
        self.assertEqual(len(list(batches(self.ops,False))),15)
        self.assertEqual(list(batches(self.ops,True)),[self.ops])
        for n in range(1,26):
            log=replay(self.ops,n,dict(step=n))
            self.assertEqual(sum(e.get('count',e.get('advance',0)) for e in log),n)
            self.assertEqual([e['event']['index'] for e in log if 'event' in e],
                             [i for i,op in enumerate(self.ops[::2]) if 0<op['local']<n])
            self.assertEqual(log[-1]['record']['step'],n)

    def test_boundaries(self):
        for key in ('pin','preview','render','hires','pause'):
            self.ops[5][key]=True
            self.assertEqual(len(list(batches(self.ops,True))),3)
            del self.ops[5][key]
        self.ops[-1]['config']['prompt']='changed'
        self.assertEqual(len(list(batches(self.ops,True))),3)

    def test_validation(self):
        c=self.ops[0]['config']
        route=api['route_options'](self.ops[0],c,None)
        rest=[dict(route=x['route'],cfg=x['config']['cfg_scale']) for x in self.ops[2::2]]
        self.assertEqual(len(api['continuations'](rest,route,c,0)),7)
        rest[-1]['route']['points'][0]=14
        with self.assertRaises(ValueError):
            api['continuations'](rest,route,c,0)

    def test_shared_records(self):
        s=api['Sessions']()
        s.records['one']=dict(workspace='workspace1',image=b'webp',format='webp',x='tensor')
        def retain(owner,ids):
            s.command(dict(action='retain',workspace=owner,ids=ids))
        retain('workspace2',['one'])
        retain('workspace1',[])
        self.assertIn('one',s.records)
        retain('workspace2',[])
        retain('workspace1',[])
        self.assertNotIn('one',s.records)
        self.assertNotIn('x',s.images['one'])
        self.assertEqual(api['image_response_data'](s.images['one']),(b'webp','webp'))

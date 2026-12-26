import json
import threading
import time
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
import sys
from urllib.request import Request,urlopen
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from companion import Handler
from workflow import Workflow


class RemoteTests(unittest.TestCase):
    def setUp(self):
        self.jobs=[]
        self.records=[]
        self.gate=threading.Event()
        self.started=threading.Event()
        self.worker=Workflow(self.bridge)
        self.data=dict(action='start',id='test-workflow-12345',base=dict(activeStep=0,config={},branchID='test'),
                       ops=[dict(type='segment',config={},route=dict(points=[0,1,2]),local=0,**{'global':0}),
                            dict(type='event',pin=True,preview=True,render=True),
                            dict(type='segment',config={},route=dict(points=[2,3,4]),local=2,**{'global':2}),
                            dict(type='event',hires=True,pin=True),
                            dict(type='segment',config={},route=dict(points=[0,1,2]),local=0,hires=True,**{'global':4})])
        server=ThreadingHTTPServer(('127.0.0.1',0),Handler)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.addCleanup(self.gate.set)
        server.workflow=self.worker
        host='127.0.0.1:'+str(server.server_port)
        server.allowed_hosts={host}
        self.url='http://'+host+'/workflow'
        threading.Thread(target=server.serve_forever,daemon=True).start()

    def send(self,**data):
        with urlopen(Request(self.url,json.dumps(data).encode(),{'Content-Type':'application/json'}),timeout=3) as r:
            return json.load(r)

    def bridge(self,d=None):
        if d is None:
            if self.jobs and len(self.records)<len(self.jobs) and self.gate.is_set():
                n=len(self.jobs)
                self.records.append(dict(id=str(n),step=4 if n==2 else 2,sigma=0 if n>1 else .4))
            return dict(protocol=2,job=dict(id=str(len(self.jobs)),state='running',step=1),records=self.records)
        if d['action']=='run':
            self.jobs.append(d)
            self.started.set()
            return dict(id=str(len(self.jobs)))
        if d['action']=='pause':
            self.records.append(dict(id='1',step=1,sigma=.7))
            return {}
        if d['action']=='decode':
            return dict(state='complete',format='webp')
        raise AssertionError(d)

    def wait_done(self):
        deadline=time.monotonic()+3
        while self.worker.current['status']=='running' and time.monotonic()<deadline:
            time.sleep(.01)
        self.assertNotEqual(self.worker.current['status'],'running')

    def test_closed_client_and_replay(self):
        self.send(**self.data)
        self.assertTrue(self.started.wait(1))
        # A repeated Start after losing the HTTP acknowledgement must be harmless.
        self.send(**self.data)
        with self.assertRaisesRegex(ValueError,'already active'):
            self.worker.command(dict(self.data,id='another-workflow-123'))
        self.gate.set()
        self.wait_done()  # no client connected during generation
        result=self.send(action='sync',id=self.data['id'],restore=True)
        self.assertEqual(result['status'],'complete')
        self.assertEqual(result['step'],6)
        self.assertEqual(result['base'],self.data['base'])
        self.assertEqual(result['log'][1]['decoded'],'webp')
        self.assertEqual(len(self.jobs),3)
        self.assertEqual(self.jobs[1]['parent'],'1')
        self.assertEqual(self.jobs[2]['route']['sourceId'],'2')
        self.assertIsNone(self.jobs[2]['parent'])
        self.assertEqual(self.send(action='sync',id=self.data['id'],since=result['revision'])['log'],[])
        self.assertEqual(self.send(action='sync',id=self.data['id'],since=2)['log'],result['log'][2:])

    def test_manual_pause_mid_segment(self):
        self.send(**self.data)
        self.assertTrue(self.started.wait(1))
        self.send(action='pause',id=self.data['id'])
        self.wait_done()
        result=self.send(action='sync',id=self.data['id'])
        self.assertEqual(result['status'],'paused')
        self.assertEqual(result['step'],1)
        self.assertEqual(result['log'][0]['count'],1)
        self.assertEqual(len(self.jobs),1)

    def test_disconnected_scheduled_pause(self):
        self.data['ops']=self.data['ops'][:2]
        self.data['ops'][-1]['pause']=True
        self.gate.set()
        self.send(**self.data)
        self.wait_done()
        result=self.send(action='sync',id=self.data['id'],restore=True)
        self.assertEqual(result['status'],'paused')
        self.assertEqual(result['step'],2)
        self.assertEqual(len(self.jobs),1)


class GalleryRetentionTests(unittest.TestCase):
    def test_first_new_seed_preview_remains_pinned_without_browser(self):
        records={}
        retained=[]
        deleted=[]
        def bridge(d=None):
            if d is None:
                return dict(protocol=2,retention=True,records=list(records.values()))
            if d['action']=='retain':
                retained.append(set(d['ids']))
                return {}
            if d['action']=='delete':
                deleted.append(d['id'])
                records.pop(d['id'],None)
                return {}
            if d['action']=='run':
                uid=str(len(records)+len(deleted)+1)
                stop=d['route']['points'][-1]
                records[uid]=dict(id=uid,step=stop,sigma=0 if stop==3 else 1)
                return dict(id=uid)
            raise AssertionError(d)
        worker=Workflow(bridge)
        ops=[]
        for n in range(3):
            ops.append(dict(type='segment',local=n,config={},route=dict(points=[n,n+1]),**{'global':n}))
            ops.append(dict(type='event',preview=True,pin=n==2,render=n==2))
        worker.command(dict(action='start',id='gallery-test-12345',base=dict(config=dict(waitForPreview=True),activeStep=0,workspace='testworkspace',protect=[]),ops=ops))
        deadline=time.monotonic()+2
        while worker.current['status']=='running' and time.monotonic()<deadline:time.sleep(.01)
        self.assertEqual(worker.current['status'],'complete',worker.current.get('error'))
        self.assertIn('1',records)
        self.assertIn('3',records)
        self.assertNotIn('2',records)
        self.assertIn('1',retained[-1])
        self.assertIn('3',retained[-1])

    def test_checkpoint_events_bound_to_distinct_retained_records(self):
        records={}
        refs=set()
        counter=0
        def bridge(d=None):
            nonlocal counter,refs
            if d is None:return dict(protocol=2,retention=True,grouped=True,records=list(records.values()))
            if d['action']=='retain':
                refs=set(d['ids'])
                for k in list(records):
                    if k not in refs:del records[k]
                return {}
            if d['action']=='delete':
                records.pop(d['id'],None)
                return {}
            if d['action']=='run':
                counter+=1
                uid=str(counter)
                parent=d.get('parent')
                if parent:self.assertIn(parent,records)
                stop=d['route']['points'][-1]
                records[uid]=dict(id=uid,step=stop,sigma=0 if stop==3 else 3-stop)
                return dict(id=uid)
            raise AssertionError(d)
        worker=Workflow(bridge)
        ops=[]
        for n in range(3):
            ops.append(dict(type='segment',local=n,config={},route=dict(points=[n,n+1]),**{'global':n}))
            if n<2:
                ops.append(dict(type='event',checkpoint=dict(nodeId='node'+str(n),stage=0,local=n+1,**{'global':n+1})))
        worker.command(dict(action='start',id='checkpoint-test-12345',base=dict(config={},activeStep=0,workspace='testworkspace',protect=[]),ops=ops))
        deadline=time.monotonic()+2
        while worker.current['status']=='running' and time.monotonic()<deadline:time.sleep(.01)
        self.assertEqual(worker.current['status'],'complete',worker.current.get('error'))
        log=worker.command(dict(action='sync',id='checkpoint-test-12345',restore=True))['log']
        captures=[entry['checkpoint'] for entry in log if 'checkpoint' in entry]
        self.assertEqual([(c['nodeId'],c['recordId']) for c in captures],[('node0','1'),('node1','2')])
        self.assertEqual(set(records),{'1','2','3'})
        self.assertEqual(refs,{'1','2','3'})

"""Workspace recovery and focused Forge polling. No model or GPU required."""
import json
import runpy
import sys
import threading
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from workflow import Workflow

Sessions = runpy.run_path(str(ROOT / 'scripts/rin_timeline.py'), run_name='__main__')['Sessions']


class SyncTests(unittest.TestCase):
    def test_reconnect_only_to_matching_workspace(self):
        worker = Workflow(None)
        active = dict(id='active-run-111', base={'workspace':'first'}, status='running',
                      step=4, stop=False, error=None, log=[])
        worker.current = worker.runs[active['id']] = active
        sync = dict(action='sync', restore=True, fresh=True)
        self.assertEqual(worker.command(sync), {'status':'missing'})
        for ref in ({}, {'id':active['id']}):
            self.assertEqual(worker.command(dict(sync, **ref, workspace='other')), {'status':'missing'})
            self.assertEqual(worker.command(dict(sync, **ref, workspace='first'))['step'], 4)
        active['status'] = 'complete'
        worker.command(dict(action='ack', id=active['id'], workspace='other'))
        self.assertNotIn('acknowledged', active)
        worker.command(dict(action='ack', id=active['id'], workspace='first'))
        self.assertTrue(active['acknowledged'])
        # Older clients can still request a known ID.
        self.assertEqual(worker.command(dict(sync, id=active['id']))['step'], 4)

    def test_progress_omits_other_grids_and_private_record_data(self):
        sessions = Sessions()
        grid = [i/300 for i in range(301)]
        for i in range(96):
            uid = str(i).zfill(32)
            sessions.records[uid] = dict(id=uid, grid=grid, x=object(), image=b'preview',
                                         rng=object(), step=300, sigma=0)
        sessions.job = dict(state='running', id='current', step=35, config={'prompt':'tree'})
        state = sessions.status()
        self.assertTrue(state['progress_record'])
        waiting = sessions.command(dict(action='progress', id='current'))
        self.assertEqual(waiting['job'], dict(state='running', id='current', step=35))
        self.assertIsNone(waiting['record'])
        result = sessions.command(dict(action='progress', id=uid))
        self.assertEqual(result['record'], state['records'][-1])
        self.assertEqual(set(result['record']), {'id','step','sigma','grid'})
        sizes = [len(json.dumps(value).encode()) for value in (state, waiting, result)]
        self.assertLess(sizes[1]*100, sizes[0])
        print('Full state / waiting / single result (JSON bytes)', sizes)

    def test_compact_sampling_and_decode_poll(self):
        calls = []
        def bridge(request=None):
            if request is None:
                calls.append('state')
                return dict(protocol=2, records=[], progress_record=True)
            action = request['action']
            calls.append(action)
            if action == 'run':
                return dict(id='current')
            if action == 'decode':
                return dict(state='running')
            if action == 'progress':
                if 'id' not in request:
                    return dict(decode_job=dict(id='current', state='complete', format='webp'))
                self.assertEqual(request['id'], 'current')
                if calls.count('progress') == 1:
                    return dict(record=None, job=dict(id='current', state='running', step=1))
                return dict(record=dict(id='current', step=2, sigma=.3))
            raise AssertionError(request)
        worker = Workflow(bridge)
        run = dict(base=dict(config={}, activeStep=0), refs=set(), log=[], stop=False,
                   wake=threading.Event())
        ops = [dict(type='segment', config={}, route=dict(points=[0,1,2]), local=0, **{'global':0}),
               dict(type='event', render=True)]
        worker.execute(run, ops)
        self.assertEqual(run['status'], 'complete', run.get('error'))
        self.assertEqual(run['log'][-1]['decoded'], 'webp')
        self.assertEqual(calls, ['state','run','progress','progress','decode','progress'])

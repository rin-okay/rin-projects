"""Exercise control residency against the production Timeline sampler loop."""
import sys
import threading
import unittest
from types import SimpleNamespace as NS
from unittest.mock import patch
import test_sampler_equivalence as sampler
from test_sessions import api,C

MiB=1024**2
ControlNet=type('ControlNet',(),{'__module__':'backend.patcher.controlnet'})


class Memory(unittest.TestCase):
    def setUp(self):
        self.events=[]
        self.mm=NS(extra_reserved_memory=lambda:600*MiB,
                   soft_empty_cache=lambda:self.events.append('empty'))
        self.patcher=NS(load_device=NS(type='cuda'),offload_device=NS(type='cpu'),
                        loaded_size=lambda:2386*MiB,detach=lambda:self.events.append('detach'))
        self.control=ControlNet()
        self.control.control_model_wrapped=self.patcher
        self.control.previous_controlnet=None
        self.control.timestep_range=None
        self.control.cleanup=lambda:self.events.append('cleanup')
        self.original=NS(controlnet_linked_list=None)
        self.extra=[object()]
        self.unet=NS(controlnet_linked_list=self.control,extra_model_patchers_during_sampling=self.extra,
                     extra_preserved_memory_during_sampling=100*MiB,memory_required=lambda shape:800*MiB)
        self.unet.add_extra_preserved_memory_during_sampling=lambda n:setattr(self.unet,
            'extra_preserved_memory_during_sampling',self.unet.extra_preserved_memory_during_sampling+n)
        backend=patch.dict(sys.modules,{'backend':NS(memory_management=self.mm)})
        backend.start()
        self.addCleanup(backend.stop)

    def test_queued_sampling_reserve_is_scoped(self):
        self.unet.load_device=self.patcher.load_device
        self.unet.offload_device=self.patcher.offload_device
        def reserve():
            return api['sampling_headroom'](self.unet,NS(shape=(1,4,108,61)),True)
        for _ in range(2):
            with reserve():
                self.assertEqual(self.unet.extra_preserved_memory_during_sampling,1048*MiB)
            self.assertEqual(self.unet.extra_preserved_memory_during_sampling,100*MiB)
        with self.assertRaises(RuntimeError),reserve():
            raise RuntimeError('sampler failed')
        self.assertEqual(self.unet.extra_preserved_memory_during_sampling,100*MiB)
        self.mm.extra_reserved_memory=lambda:2048*MiB
        with reserve():
            self.assertEqual(self.unet.extra_preserved_memory_during_sampling,100*MiB)

    def test_reserve_and_cleanup(self):
        lease=api['control_residency'](self.original,self.unet,self.control)
        lease.prepare(NS(shape=(1,4,96,96)),True)
        self.assertEqual(self.unet.extra_preserved_memory_during_sampling,1048*MiB)
        self.unet.extra_model_patchers_during_sampling.append(self.patcher)
        lease.release()
        lease.release()
        self.assertEqual(self.events,['cleanup','detach','empty'])
        self.assertIs(self.unet.extra_model_patchers_during_sampling,self.extra)
        self.assertEqual(len(self.extra),1)
        self.assertEqual(self.unet.extra_preserved_memory_during_sampling,100*MiB)
        self.assertIsNone(self.unet.controlnet_linked_list)

    def test_respect_native_and_other_adapters(self):
        lease=api['control_residency']
        self.assertIsNone(lease(self.unet,self.unet,self.control))
        self.assertIsNone(lease(self.original,self.unet,NS()))
        self.control.previous_controlnet=object()
        self.assertIsNone(lease(self.original,self.unet,self.control))
        self.control.previous_controlnet=None
        self.patcher.offload_device=self.patcher.load_device
        state=lease(self.original,self.unet,self.control)
        state.prepare(NS(shape=(1,4,64,64)),False)
        state.release(native_cleaned=True)
        self.assertFalse(self.events)

    def run_control(self,points,exact=True,fail=False,pause_at=None):
        harness=sampler.Parity('test_all_splits')
        harness.setUp()
        self.addCleanup(harness.doCleanups)
        modules=sys.modules['modules']
        sd=modules.shared.sd_model
        sd.forge_objects_after_applying_lora.shallow_copy=lambda:NS(unet=self.original)
        def attach(p,*unused):
            script=NS(current_params={0:NS(model=True)},process_before_every_sampling=lambda *a,**k:
                      setattr(sd.forge_objects,'unet',self.unet))
            p.timeline_control=(script,[NS(model='test',module='shuffle')])
            p.scripts=NS()
        create=modules.sd_samplers.create_sampler
        def make(*args):
            obj=create(*args)
            native,run=obj.func,obj.sample
            def step(*a,**kw):
                gate=self.unet.controlnet_linked_list
                self.events.append('absent' if gate is None else 'active' if gate.timestep_range is None else 'gated')
                if fail:raise RuntimeError('sampler failed')
                return native(*a,**kw)
            def sample(*a,**kw):
                if self.unet.controlnet_linked_list:self.events.append('load')
                out=run(*a,**kw)
                if self.unet.controlnet_linked_list:self.control.cleanup()
                return out
            obj.func,obj.sample=step,sample
            return obj
        modules.sd_samplers.create_sampler=make
        c=dict(C,steps=21)
        unit=dict(exact=exact,guidance_start=1/21,guidance_end=3/21)
        parts=[api['route_options'](dict(route=dict(points=x,control=unit)),c,None) for x in points]
        route=parts[0]
        route['parts']=[(x,6) for x in parts[1:]]
        pause=threading.Event()
        with patch.dict(api['generate'].__globals__,attach_panels=attach):
            try:
                api['generate'](c,None,21,pause,lambda n:pause.set() if n==pause_at else None,route)
            finally:
                self.assertIs(sd.forge_objects.unet,self.original)

    def test_reset_reentry_and_tail(self):
        self.run_control([[0,1,2,3,4],[2,3,4,5]])
        self.assertEqual(self.events,['load','gated','active','active','gated','active',
                                     'cleanup','detach','empty','absent','absent'])

    def test_inactive_resume(self):
        self.patcher.loaded_size=lambda:0
        self.run_control([[3,4,5]])
        self.assertEqual(self.events,['cleanup','absent','absent'])

    def test_failure(self):
        with self.assertRaisesRegex(RuntimeError,'sampler failed'):
            self.run_control([[1,2,3]],fail=True)
        self.assertEqual(self.events,['load','active','cleanup','detach','empty'])

    def test_pause(self):
        self.run_control([[1,2,3]],pause_at=1)
        self.assertEqual(self.events,['load','active','cleanup','detach','empty'])

    def test_native_percentage(self):
        self.run_control([[3,4,5]],exact=False)
        self.assertEqual(self.events,['load','active','active','cleanup','detach','empty'])

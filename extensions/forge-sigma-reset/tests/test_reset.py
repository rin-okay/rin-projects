from collections import namedtuple
import importlib.util
import math
from pathlib import Path
import sys
import types
import unittest

file = Path(__file__).resolve().parents[1] / "scripts" / "forge_sigma_reset.py"
spec = importlib.util.spec_from_file_location("forge_sigma_reset", file)
m = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = m
spec.loader.exec_module(m)


def karras(n=30):
    return [(14.61464**(1/7) + i/(n-1)*(0.0292**(1/7)-14.61464**(1/7)))**7
            for i in range(n)] + [0.]


class ResetTests(unittest.TestCase):
    def setUp(self):
        self.s = karras()

    def test_backward(self):
        ops, count, skipped = m.plan(30, m.resolve(m.extract("abc <reset:15:5> def"), self.s))
        self.assertEqual(count, 40)
        self.assertEqual(skipped, 0)
        self.assertEqual(ops[0].positions, tuple(range(16)))
        self.assertEqual(ops[1], m.Reset(15, 5))
        self.assertEqual(ops[2].positions, tuple(range(5,31)))

    def test_forward(self):
        ops, count, skipped = m.plan(30, m.resolve(m.extract("<reset:0.2:0.9>"), self.s))
        self.assertEqual(count, 10)
        self.assertEqual(ops[0].positions, (0,1,2,3,4,5,6,27))
        self.assertEqual(ops[1].positions, (27,28,29,30))

    def test_fractional_rewind(self):
        ops, count, _ = m.plan(30, m.resolve(m.extract("<reset:0.9:0.2>"), self.s))
        self.assertEqual(count, 51)
        self.assertEqual(ops[1], m.Reset(27, 6))

    def test_multiple_and_skipped(self):
        tags = m.extract("<reset:3:20><reset:4:1><reset:21:19>")
        ops, count, skipped = m.plan(30, m.resolve(tags, self.s))
        self.assertEqual((count, skipped), (16, 1))

    def test_same_trigger_once_each(self):
        _, count, skipped = m.plan(30, [m.Reset(5, 1), m.Reset(5, 2)])
        self.assertEqual((count, skipped), (37, 0))

    def test_percent(self):
        r = m.resolve(m.extract("<rewind:20:50%>"), self.s)[0]
        self.assertEqual(r.to, min(range(20), key=lambda i:abs(self.s[i]-(self.s[0]+self.s[20])/2)))

    def test_invalid(self):
        for t in ["<reset:15:5", "<reset:30:5>", "<reset:5:5>", "<reset:1.5:2>",
                  "<reset:5:31>", "<reset:5:2:bogus>"]:
            with self.subTest(t=t), self.assertRaises(ValueError):
                m.resolve(m.extract(t), self.s)

    def test_budgets(self):
        r = m.Reset(15,5)
        pair = tuple(self.s[14:16])
        scale, cap, extra, mode = m.rewind_budget(r,self.s,"sample_euler_ancestral",1.,1.,False,pair)
        self.assertEqual(mode, "matched")
        self.assertAlmostEqual(math.hypot(m.up(*pair,1)*cap,extra),m.up(*self.s[4:6],1))
        self.assertGreater(extra,0)
        self.assertEqual(scale,1)
        for sampler,eta in [("sample_euler",1.),("sample_euler_ancestral",0.)]:
            _,_,extra,mode=m.rewind_budget(r,self.s,sampler,eta,1.,False,pair)
            self.assertEqual(mode,"exact")
            self.assertAlmostEqual(extra,math.sqrt(self.s[5]**2-self.s[15]**2))

    def test_cap(self):
        sigmas=[10.,9.,8.,1.,0.]
        r=m.Reset(2,1)
        # A supplied transition with more ordinary injection than target.
        _,cap,extra,_=m.rewind_budget(r,sigmas,"sample_lcm",1.,1.,False,(11.,10.))
        self.assertAlmostEqual(cap,.9)
        self.assertAlmostEqual(extra,0)

    def test_flow_variance(self):
        r=m.Reset(2,1,"exact")
        scale,_,extra,_=m.rewind_budget(r,[1.,.8,.4,0.],"sample_euler",1.,1.,True,None)
        self.assertAlmostEqual(scale*(1-.4),1-.8)
        self.assertAlmostEqual(math.hypot(scale*.4,extra),.8)

    def test_wrapper_signature_and_reuse(self):
        def fn(model,x,sigmas,callback=None):
            return x
        sampler=types.SimpleNamespace(func=fn)
        m.attach(sampler,(("15","5"),))
        first=sampler.func
        m.attach(sampler,(("20","2"),))
        self.assertIs(sampler.func.__wrapped__,fn)
        self.assertIsNot(first,sampler.func)
        self.assertEqual(list(m.inspect.signature(sampler.func).parameters),["model","x","sigmas","callback"])

    def test_extend_prompt_conditioning_holds_final_without_mutation(self):
        Entry = namedtuple("Entry", "end_at_step cond")
        pos = [Entry(14, "seed"), Entry(30, "final")]
        neg = [Entry(14, "negA"), Entry(30, "negB")]
        static = [Entry(30, "static")]
        a = types.SimpleNamespace(schedules=pos, weight=0.7)
        b = types.SimpleNamespace(schedules=static, weight=1.2)
        cond = types.SimpleNamespace(shape=(1,), batch=[[a,b]])
        original = {"cond":cond, "uncond":[neg], "other":42}
        result = m.extend_prompt_conditioning(original, 40)
        self.assertIsNot(result, original)
        self.assertIsNot(result["cond"], cond)
        self.assertEqual(result["cond"].batch[0][0].schedules, [Entry(14,"seed"),Entry(40,"final")])
        self.assertEqual(result["cond"].batch[0][0].weight, 0.7)
        self.assertIs(result["cond"].batch[0][1], b)
        self.assertEqual(result["uncond"][0], [Entry(14,"negA"),Entry(40,"negB")])
        self.assertEqual(result["other"], 42)
        self.assertEqual(pos[-1].end_at_step, 30)
        self.assertEqual(neg[-1].end_at_step, 30)
        self.assertIs(a.schedules, pos)
        self.assertIs(original["uncond"][0], neg)

    def test_extend_prompt_conditioning_no_schedule_or_shorter_run(self):
        Entry = namedtuple("Entry", "end_at_step cond")
        short = [Entry(14,"seed"),Entry(30,"final")]
        self.assertIs(m.extend_schedule(short,10), short)
        self.assertEqual(m.extend_prompt_conditioning({"cond":None,"uncond":None},40), {"cond":None,"uncond":None})
        self.assertIsNone(m.extend_prompt_conditioning(None,40))

    def test_absolute_native_strength_mapping(self):
        for strength in (0.1, 0.2, 0.4, 0.5, 0.8, 0.9):
            target = m.absolute_position(f"abs{strength}", 30)
            self.assertEqual(target, 30-int(min(strength,.999)*30)-1)
        self.assertEqual(m.absolute_position("abs80%", 30), 5)
        self.assertEqual(m.absolute_position("abs0", 30), 30)
        self.assertEqual(m.absolute_position("ABS100%", 30), 0)
        self.assertEqual(m.absolute_position("abs0.4", 75, True), 45)
        self.assertEqual(m.absolute_position("abs0.8", 75, True), 15)
        for value in ("abs1.1", "abs101%", "abs-1", "absnan", "abs"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                m.absolute_position(value, 30)

    def test_absolute_rewind_before_active_start(self):
        resets = m.resolve(m.extract("<reset:0.5:abs0.8>"), self.s, start=17)
        self.assertEqual(resets, [m.Reset(24,5,"exact")])
        ops, count, skipped = m.plan(30, resets, start=17)
        self.assertEqual((count, skipped), (32,0))
        self.assertEqual(ops[0].positions, tuple(range(17,25)))
        self.assertEqual(ops[2].positions, tuple(range(5,31)))

    def test_absolute_fixed_steps(self):
        resets = m.resolve(m.extract("<reset:0.5:abs0.8>"), karras(75), start=45, fixed=True)
        self.assertEqual(resets, [m.Reset(60,15,"exact")])
        self.assertEqual(m.plan(75, resets, start=45)[1:], (75,0))

    def test_absolute_mixed_and_explicit_modes(self):
        tags = m.extract("<reset:3:abs80%:matched><reset:5:1><reset:7:50%>")
        resets = m.resolve(tags, self.s, start=17)
        self.assertEqual(resets[0], m.Reset(20,5,"matched"))
        self.assertEqual(resets[1], m.Reset(22,18,"matched"))
        self.assertEqual(resets[2].at, 24)
        self.assertGreaterEqual(resets[2].to, 17)
        self.assertEqual(m.plan(30, resets, start=17)[2], 0)
        self.assertEqual(m.resolve(m.extract("<reset:2:abs0>"), self.s, start=17),
                         [m.Reset(19,30,"exact")])
        self.assertEqual(m.resolve(m.extract("<reset:0:abs1>"), self.s, start=17),
                         [m.Reset(17,0,"exact")])

    def test_absolute_execution(self):
        class Sigmas(list):
            def detach(self): return self
            def cpu(self): return self
            def to(self, other): return self
            def __getitem__(self,k):
                return Sigmas([self[i] for i in k]) if isinstance(k,list) else super().__getitem__(k)
        class Noise(float):
            def to(self, x): return self
        runs, calls = [], []
        def sample_euler(model,x,sigmas,callback=None,disable=False):
            runs.append(list(sigmas))
            for i in range(len(sigmas)-1):
                callback({"i":i,"x":x})
                x += 1
            return x
        shared=types.SimpleNamespace(state=types.SimpleNamespace(interrupted=False,skipped=False),
                                     opts=types.SimpleNamespace(img2img_fix_steps=False))
        kd=types.SimpleNamespace(torch=types.SimpleNamespace(randn_like=lambda x:Noise(1)))
        unet=types.SimpleNamespace(model_options={"transformer_options":{"sampling_sigmas":Sigmas(self.s)}})
        p=types.SimpleNamespace(extra_generation_params={},seeds=[1],is_hr_pass=False,
            sd_model=types.SimpleNamespace(forge_objects=types.SimpleNamespace(unet=unet)))
        sampler=types.SimpleNamespace(p=p,model_wrap_cfg=types.SimpleNamespace(),
            config=types.SimpleNamespace(total_steps=lambda n:n))
        model=types.SimpleNamespace(inner_model=types.SimpleNamespace(predictor=types.SimpleNamespace(prediction_type="eps")))
        from unittest.mock import patch
        with patch.dict(sys.modules,{"modules":types.SimpleNamespace(shared=shared),
                                      "k_diffusion":types.SimpleNamespace(sampling=kd)}):
            x=m.execute(sample_euler,sampler,model,0.,Sigmas(self.s[17:]),
                        (("0.5","abs0.8"),),{"callback":lambda d:calls.append(d["i"])})
        self.assertEqual(calls,list(range(32)))
        self.assertEqual(runs,[self.s[17:25],self.s[5:]])
        self.assertEqual(shared.state.sampling_steps,32)
        self.assertAlmostEqual(x,32+math.sqrt(self.s[5]**2-self.s[24]**2))
        with self.assertRaisesRegex(ValueError,"does not match"):
            m.full_schedule_for_absolute(p, Sigmas(self.s[17:-1]+[0.01]))
        with self.assertRaisesRegex(ValueError,"unavailable"):
            m.full_schedule_for_absolute(types.SimpleNamespace(), Sigmas(self.s[17:]))

    def test_execute_euler_ancestral(self):
        class Sigmas(list):
            def detach(self): return self
            def cpu(self): return self
            def __getitem__(self,k):
                return Sigmas([self[i] for i in k]) if isinstance(k,list) else super().__getitem__(k)
        class Noise(float):
            def to(self,x): return self
        calls=[]
        noise_calls=[]
        def sample_euler_ancestral(model,x,sigmas,callback=None,disable=False,eta=1.,s_noise=1.,noise_sampler=None):
            for i,(a,b) in enumerate(zip(sigmas,sigmas[1:])):
                callback({"i":i,"x":x})
                if b:
                    noise_calls.append(float(noise_sampler(a,b))*m.up(a,b,eta)*s_noise)
                x += 1
            return x
        shared=types.SimpleNamespace(state=types.SimpleNamespace(interrupted=False,skipped=False))
        kd=types.SimpleNamespace(torch=types.SimpleNamespace(randn_like=lambda x:Noise(1)),
            BrownianTreeNoiseSampler=type("BrownianTreeNoiseSampler",(),{}),
            default_noise_sampler=lambda x:lambda a,b:1.)
        p=types.SimpleNamespace(extra_generation_params={},seeds=[1],is_hr_pass=False)
        sampler=types.SimpleNamespace(p=p,model_wrap_cfg=types.SimpleNamespace(),
            config=types.SimpleNamespace(total_steps=lambda n:n))
        model=types.SimpleNamespace(inner_model=types.SimpleNamespace(predictor=types.SimpleNamespace(prediction_type="eps")))
        from unittest.mock import patch
        with patch.dict(sys.modules,{"modules":types.SimpleNamespace(shared=shared),
                                      "k_diffusion":types.SimpleNamespace(sampling=kd)}):
            x=m.execute(sample_euler_ancestral,sampler,model,0.,Sigmas(self.s),
                        (("15","5"),),{"callback":lambda d:calls.append(d["i"])})
        self.assertEqual(calls,list(range(40)))
        self.assertEqual(shared.state.sampling_steps,40)
        self.assertEqual(shared.state.sampling_step,40)
        self.assertGreater(x,40)
        self.assertAlmostEqual(noise_calls[15],m.up(*self.s[5:7],1.))


if __name__=="__main__":
    unittest.main()

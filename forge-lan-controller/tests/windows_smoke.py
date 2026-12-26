"""Run ONLY as a separate S4U task, with controller stopped. Never launches a GUI."""
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import traceback
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import winjob

base=Path(__file__).resolve().parents[1]/'data'
base.mkdir(exist_ok=True)
result={}
try:
    result['station']=winjob.isolation()
    child="import time; print('child-ready',flush=True); time.sleep(120)"
    parent="import subprocess,sys,time; subprocess.Popen([sys.executable,'-c',"+repr(child)+"]); print('parent-ready',flush=True); time.sleep(120)"
    job=winjob.Job(subprocess.list2cmdline([sys.executable,'-c',parent]),base,dict(os.environ),base/'smoke.log')
    try:
        deadline=time.monotonic()+15
        while job.active()<2 and time.monotonic()<deadline:time.sleep(.1)
        assert job.active()>=2,'Parent/child not both in job'
        result['parent_and_child_contained']=True
        job.close()
        result['closed']=True
    finally:
        job.close()
    result['passed']=True
except BaseException:
    result['passed']=False
    result['error']=traceback.format_exc()
(base/'windows-smoke-result.json').write_text(json.dumps(result,indent=2))
sys.exit(0 if result['passed'] else 1)

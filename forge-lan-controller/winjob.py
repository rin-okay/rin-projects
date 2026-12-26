"""Windows-only fail-closed background launch and lifetime containment."""
import ctypes as C
from ctypes import wintypes as W
import os
import subprocess


def isolation():
    if os.name != 'nt':
        raise RuntimeError('Process management requires Windows 10; demo cannot launch processes')
    u = C.WinDLL('user32', use_last_error=True)
    u.GetProcessWindowStation.restype = W.HANDLE
    u.GetUserObjectInformationW.argtypes = [W.HANDLE, C.c_int, W.LPVOID, W.DWORD, C.POINTER(W.DWORD)]
    name, needed = C.create_unicode_buffer(256), W.DWORD()
    if not u.GetUserObjectInformationW(u.GetProcessWindowStation(), 2, name, C.sizeof(name), C.byref(needed)):
        raise C.WinError(C.get_last_error())
    if name.value.lower() == 'winsta0':
        raise RuntimeError('Interactive desktop rejected. Use Install-Background.ps1 (S4U task).')
    return name.value


class Job:
    def __init__(self, command, cwd, env, log):
        isolation()
        import _winapi
        self.k = C.WinDLL('kernel32', use_last_error=True)
        k = self.k
        k.CreateJobObjectW.argtypes = [W.LPVOID, W.LPCWSTR]
        k.CreateJobObjectW.restype = W.HANDLE
        k.SetInformationJobObject.argtypes = [W.HANDLE, C.c_int, W.LPVOID, W.DWORD]
        k.AssignProcessToJobObject.argtypes = [W.HANDLE, W.HANDLE]
        k.QueryInformationJobObject.argtypes = [W.HANDLE, C.c_int, W.LPVOID, W.DWORD, W.LPVOID]
        k.TerminateJobObject.argtypes = [W.HANDLE, W.UINT]
        k.CloseHandle.argtypes = [W.HANDLE]
        k.ResumeThread.argtypes = [W.HANDLE]
        k.ResumeThread.restype = W.DWORD
        class Basic(C.Structure):
            _fields_ = [('p', C.c_int64), ('j', C.c_int64), ('flags', W.DWORD), ('min', C.c_size_t), ('max', C.c_size_t), ('active', W.DWORD), ('affinity', C.c_size_t), ('priority', W.DWORD), ('sched', W.DWORD)]
        class IO(C.Structure):
            _fields_ = [(n, C.c_uint64) for n in ['ro','wo','oo','rb','wb','ob']]
        class Extended(C.Structure):
            _fields_ = [('basic', Basic), ('io', IO), ('pm', C.c_size_t), ('jm', C.c_size_t), ('pp', C.c_size_t), ('pj', C.c_size_t)]
        self.job = k.CreateJobObjectW(None, None)
        self.process = None
        if not self.job:
            raise C.WinError(C.get_last_error())
        limits = Extended()
        limits.basic.flags = 0x2000  # KILL_ON_JOB_CLOSE, explicitly no breakaway
        ui = W.DWORD(0xFF)  # handles, clipboard, desktop, global atoms, display, exit Windows
        try:
            self.check(k.SetInformationJobObject(self.job, 9, C.byref(limits), C.sizeof(limits)))
            self.check(k.SetInformationJobObject(self.job, 4, C.byref(ui), C.sizeof(ui)))
            import msvcrt
            with open(os.devnull, 'rb') as inp, open(log, 'ab', buffering=0) as out:
                handles = [msvcrt.get_osfhandle(f.fileno()) for f in (inp, out)]
                for h in handles:
                    os.set_handle_inheritable(h, True)
                si = subprocess.STARTUPINFO()
                si.dwFlags = subprocess.STARTF_USESTDHANDLES | subprocess.STARTF_USESHOWWINDOW
                si.wShowWindow = 0
                si.hStdInput, si.hStdOutput, si.hStdError = handles[0], handles[1], handles[1]
                si.lpAttributeList = {'handle_list': handles}
                try:
                    hp, ht, self.pid, _ = _winapi.CreateProcess(None, command, None, None, True,
                        0x08000000 | 0x00000004 | 0x00000400, env, str(cwd), si)
                finally:
                    for h in handles:
                        os.set_handle_inheritable(h, False)
            self.process = hp
            try:
                self.check(k.AssignProcessToJobObject(self.job, hp))
                if k.ResumeThread(ht) == 0xFFFFFFFF:
                    raise RuntimeError('ResumeThread failed')
            except BaseException:
                _winapi.TerminateProcess(hp, 1)
                raise
            finally:
                _winapi.CloseHandle(ht)
        except BaseException:
            self.close()
            raise

    @staticmethod
    def check(ok):
        if not ok:
            raise C.WinError(C.get_last_error())

    def close(self):
        if getattr(self, 'job', None):
            self.k.TerminateJobObject(self.job, 1)
            self.k.CloseHandle(self.job)
            self.job = None
        if getattr(self, 'process', None):
            self.k.CloseHandle(self.process)
            self.process = None

    def active(self):
        class Accounting(C.Structure):
            _fields_ = [(n, C.c_int64) for n in ('user','kernel','period_user','period_kernel')] + [(n, W.DWORD) for n in ('faults','total','active','terminated')]
        info = Accounting()
        self.check(self.k.QueryInformationJobObject(self.job, 1, C.byref(info), C.sizeof(info), None))
        return info.active

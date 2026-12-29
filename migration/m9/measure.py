import os, time, subprocess,ctypes as c,statistics,tempfile,shutil
from ctypes import wintypes as w
from pathlib import Path
class Stats(c.Structure):
    _fields_=[('cb',w.DWORD),('faults',w.DWORD),('peak',c.c_size_t),('rest',c.c_size_t*7)]
pm=c.WinDLL('psapi').GetProcessMemoryInfo
pm.argtypes=(w.HANDLE,c.POINTER(Stats),w.DWORD)
pm.restype=w.BOOL
exe=Path('dist/DayDream-1.1.0-windows-x64/DayDream.exe').resolve()
with tempfile.TemporaryDirectory(dir='.tmp/native-746d49d') as td:
    root=Path(td).resolve()
    env=dict(os.environ,LOCALAPPDATA=str(root),AC_HOME=str(root/'empty'),PATH=os.path.join(os.environ['SystemRoot'],'System32'))
    for key in list(env):
        if key.startswith('DAYDREAM_M'):del env[key]
    for name,args in [('legacy',[shutil.which('node.exe'),'cli/main.ts','--version']),('native',[exe,'--version'])]:
        ms=[];mib=[]
        for i in range(6):
            start=time.perf_counter()
            p=subprocess.Popen(args,env=env,stdout=subprocess.PIPE,stderr=subprocess.PIPE,creationflags=subprocess.CREATE_NO_WINDOW)
            out,err=p.communicate(timeout=10)
            assert p.returncode==0 and out.strip()==b'DayDream 1.1.0',err[:64]
            end=time.perf_counter()
            s=Stats();s.cb=c.sizeof(s)
            assert pm(int(p._handle),c.byref(s),s.cb)
            if i:ms.append((end-start)*1000);mib.append(s.peak/1048576)
        print(name,'ms',round(statistics.median(ms),2),'MiB',round(statistics.median(mib),2),'trials',[round(t,1) for t in ms])

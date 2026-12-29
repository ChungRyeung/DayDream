"""Run this Windows-only test against a locally built, trusted native desktop.

The mock supervisor accesses only the disposable child process. No global
mouse/keyboard events, external account, installed service or browser.
"""
import ctypes as c
from ctypes import wintypes as w
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

user = c.WinDLL('user32', use_last_error=True)
callback = c.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
user.EnumWindows.argtypes = [callback, w.LPARAM]
user.EnumChildWindows.argtypes = [w.HWND, callback, w.LPARAM]
user.GetWindowThreadProcessId.argtypes = [w.HWND, c.POINTER(w.DWORD)]
user.GetClassNameW.argtypes = [w.HWND, w.LPWSTR, c.c_int]
user.IsWindowEnabled.argtypes = [w.HWND]
user.IsWindowVisible.argtypes = [w.HWND]
user.SendMessageTimeoutW.argtypes = [w.HWND, w.UINT, w.WPARAM, w.LPARAM, w.UINT, w.UINT, c.POINTER(c.c_size_t)]
user.PostMessageW.argtypes = [w.HWND,w.UINT,w.WPARAM,w.LPARAM]

def owned(app, handle):
    pid = w.DWORD()
    user.GetWindowThreadProcessId(handle, c.byref(pid))
    return app.poll() is None and app.pid == pid.value

def find(app, caption=None, dialog='DayDream.Native.Preview'):
    found = []
    @callback
    def child(h, _):
        if owned(app, h) and user.IsWindowEnabled(h) and user.IsWindowVisible(h):
            buf = c.create_unicode_buffer(200)
            user.GetClassNameW(h, buf, len(buf))
            if buf.value.lower() == 'button':
                result = c.c_size_t()
                if user.SendMessageTimeoutW(h, 0x0D, len(buf), c.addressof(buf), 2, 200, c.byref(result)) and buf.value == caption:
                    found.append(h)
                    return True
        return True
    @callback
    def window(h, _):
        if owned(app, h):
            buf = c.create_unicode_buffer(100)
            user.GetClassNameW(h, buf, len(buf))
            if buf.value == dialog:
                if caption is None:
                    found.append(h)
                else:
                    user.EnumChildWindows(h, child, 0)
        return True
    until = time.monotonic() + 8
    while time.monotonic() < until and app.poll() is None:
        user.EnumWindows(window, 0)
        if found and owned(app, found[-1]):
            return found[-1]
        time.sleep(0.05)
    raise AssertionError((dialog, caption, app.poll()))

def post(app, handle, message, code=0):
    if not owned(app, handle) or not user.PostMessageW(handle, message, code, 0):
        raise AssertionError('fixture control closed')

def click(app, caption):
    post(app, find(app,caption), 0xF5)
    time.sleep(0.12)

def main(exe):
    assert exe.is_file()
    with tempfile.TemporaryDirectory(prefix='dd9-ui-') as work:
        project = Path(work) / '임시 프로젝트'
        project.mkdir()
        (project / 'app.mjs').write_text('export const sample=1')
        env = dict(os.environ, LOCALAPPDATA=work, AC_HOME=str(Path(work)/'profile'), PATH=os.path.join(os.environ['SystemRoot'],'System32'))
        check = subprocess.run([exe,'--standalone-check',project],capture_output=True,env=env,cwd=work,timeout=10,check=True)
        assert json.loads(check.stdout) == {'ok': True,'files':1,'nodes':9}
        profile = Path(env['AC_HOME'])
        profile.mkdir()
        denied = subprocess.run([exe,'--standalone-check',profile],capture_output=True,env=env,cwd=work,timeout=10)
        assert denied.returncode==2
        app = subprocess.Popen([exe,'--standalone',project], stdout=subprocess.PIPE, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL, env=env, cwd=work)
        try:
            click(app,'파일 선택')
            click(app,'미리보기')
            click(app,'파일 선택')
            click(app,'코드 지정')
            click(app,'캔버스')
            click(app,'저장')
            click(app,'저장')
            click(app,'실행 준비')
            click(app,'전체 작업실 열기')
            post(app,find(app,dialog='#32770'),0x111,6)
            out,_=app.communicate(timeout=10)
            assert app.returncode==42, app.returncode
            folder, key = out.decode('utf8').splitlines()
            assert Path(folder)==project and key.isdecimal()
            draft = json.loads((Path(work)/'DayDream-Drafts'/(key+'.json')).read_text(encoding='utf8'))
            workspace = next(n['config'] for n in draft['nodes'] if n['kind']=='Workspace')
            assert Path(workspace['dir']) == project and workspace['files']==['app.mjs']
            assert (project/'app.mjs').read_text()=='export const sample=1'
            assert len(list(project.iterdir()))==1
            print('PASS native GUI, local preview, draft save, graph and exit 42 handoff')
        finally:
            if app.poll() is None:
                app.kill()
                app.wait()

if __name__ == '__main__':
    main(Path(sys.argv[1]).resolve())

"""Isolated Windows smoke for the packaged Rust owner, real HWND and workflow.
Only controls belonging to the child PID are addressed. No provider, Node,
external process launcher, actual profile, account, browser, or global input.
"""
import ctypes as c
from ctypes import wintypes as w
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import time

ui = runpy.run_path(str(Path(__file__).with_name('standalone-smoke.py')))
user, callback, owned = (ui[k] for k in ('user', 'callback', 'owned'))
find, post, click = (ui[k] for k in ('find', 'post', 'click'))
user.IsWindowVisible.argtypes = [w.HWND]
user.GetWindowLongW.argtypes = [w.HWND, c.c_int]


def send(handle, msg, n, buffer):
    result = c.c_size_t()
    assert user.SendMessageTimeoutW(handle, msg, n, c.addressof(buffer), 2, 1000, c.byref(result))
    return result.value


def edits(app, writable):
    handles = []
    @callback
    def child(h, _):
        if owned(app, h) and user.IsWindowVisible(h):
            name = c.create_unicode_buffer(64)
            user.GetClassNameW(h, name, len(name))
            if name.value.lower() == 'edit':
                readonly = bool(user.GetWindowLongW(h, -16) & 0x800)
                if readonly != writable:
                    handles.append(h)
        return True
    user.EnumChildWindows(find(app), child, 0)
    return handles


def text(app, value):
    handles = edits(app, True)
    assert handles, 'No editable field'
    h = handles[-1]
    assert owned(app, h)
    assert send(h, 12, 0, c.create_unicode_buffer(value))


def combo_boxes(app):
    boxes = []
    @callback
    def child(h, _):
        name = c.create_unicode_buffer(64)
        if owned(app, h) and user.IsWindowVisible(h):
            user.GetClassNameW(h, name, len(name))
            if name.value.lower() == 'combobox':
                boxes.append(h)
        return True
    user.EnumChildWindows(find(app), child, 0)
    return boxes


def choose_local_template(app):
    boxes = combo_boxes(app)
    assert len(boxes) == 1 and owned(app, boxes[0])
    result = c.c_size_t()
    assert user.SendMessageTimeoutW(boxes[0], 0x014e, 1, 0, 2, 1000, c.byref(result))
    assert result.value == 1


def choose(app, label, position=None):
    # Look up the literal choice, not the creation order of native controls.
    matches = []
    for h in combo_boxes(app):
        assert owned(app, h)
        i = send(h, 0x0158, w.WPARAM(-1).value, c.create_unicode_buffer(label))  # CB_FINDSTRINGEXACT
        if i < 500:
            matches.append((h, i))
    if position is not None:
        assert len(matches) == 2
        matches = [matches[position]]
    assert len(matches) == 1, ('Unknown or ambiguous fixture option', label)
    h, i = matches[0]
    result = c.c_size_t()
    assert owned(app, h)
    assert user.SendMessageTimeoutW(h, 0x014e, i, 0, 2, 1000, c.byref(result))
    assert result.value == i


def body(app):
    buf = c.create_unicode_buffer(8192)
    for h in edits(app, False):
        if owned(app, h):
            send(h, 13, len(buf), buf)
            if buf.value:
                return buf.value
    return ''


def await_text(app, value):
    for _ in range(140):
        if value in body(app):
            return
        time.sleep(.075)
    raise AssertionError(('Expected text', value))


def confirm(app, name):
    click(app, name)
    box = find(app, dialog='#32770')
    title = c.create_unicode_buffer(128)
    send(box, 13, len(title), title)
    assert title.value == 'DayDream · 작업 확인'
    post(app, box, 0x111, 6)
    time.sleep(0.25)


def session_controls(app, cli, parent):
    click(app, '개입 · 관리')
    click(app, '세션 · Git · 훅')
    find(app, '작업 이어가기')
    await_text(app, parent + ' · open')
    click(app, '기억 · 제외')
    find(app, '설정 반영')
    pin = 'Keep fixture formatting'
    choose(app, '기억 고정')
    # The single-line expiry field keeps its default. Set only ES_MULTILINE.
    inputs = [h for h in edits(app, True) if user.GetWindowLongW(h, -16) & 4]
    assert len(inputs) == 1 and owned(app, inputs[0])
    assert send(inputs[0], 12, 0, c.create_unicode_buffer(pin))
    click(app, '설정 반영')
    await_text(app, pin)
    click(app, '세션 관리')
    find(app, '작업 이어가기')
    await_text(app, pin)
    click(app, '작업 이어가기')
    find(app, '역할별 연결 내용')
    text(app, 'Continue the disposable example')
    click(app, '역할별 연결 내용')
    find(app, '현재 원본에서 시작')
    await_text(app, 'Continue the disposable example')
    # The selected team contains cloud roles. The project pin is retained
    # locally, but must not be broadcast as part of the shared instruction.
    assert '현재 파일' in body(app) and '분기 파일' in body(app)
    assert pin not in body(app) and 'Fixture answer' not in body(app)
    assert len(cli('list').splitlines()) == 1  # Preview is read-only.
    confirm(app, '현재 원본에서 시작')
    find(app, '작업 내용')
    children = {line.split('\t')[0] for line in cli('list').splitlines()} - {parent}
    assert len(children) == 1
    child = children.pop()
    assert len(child) == 32 and cli('status', child).startswith('ready\t')
    assert cli('status', parent).startswith('undone\t')
    click(app, '개입 · 관리')
    click(app, '세션 · Git · 훅')
    await_text(app, '이전 실행  ' + parent)
    assert pin in body(app)
    click(app, '기억 · 제외')
    find(app, '설정 반영')
    await_text(app, child + ' · open')
    assert pin in body(app)
    click(app, '노드로')
    find(app, '개입 · 관리')
    print('PASS session home -> memory -> read-only context preview -> fresh child', flush=True)


def expand_usage(app):
    # Wide dashboards start with the inspector collapsed. Use the real
    # header hit target before exercising the accessible detail controls.
    time.sleep(.55)
    if combo_boxes(app):
        return
    user.SetThreadDpiAwarenessContext(c.c_void_p(-4))
    user.GetDpiForWindow.argtypes = [w.HWND]
    user.GetClientRect.argtypes = [w.HWND, c.POINTER(w.RECT)]
    h = find(app)
    rect = w.RECT()
    assert owned(app, h) and user.GetClientRect(h, c.byref(rect))
    ratio = user.GetDpiForWindow(h) / 96
    point = int(rect.right - 82*ratio) + (int(30*ratio) << 16)
    for msg in (0x201, 0x202):
        assert owned(app, h) and user.PostMessageW(h, msg, int(msg == 0x201), point)
    time.sleep(.25)


def dashboard_tabs(app):
    # Exercise the actual Direct2D tabs as well as the accessible form controls.
    user.SetThreadDpiAwarenessContext(c.c_void_p(-4))
    user.GetDpiForWindow.argtypes = [w.HWND]
    user.SetWindowPos.argtypes = [w.HWND, w.HWND, c.c_int, c.c_int, c.c_int, c.c_int, w.UINT]
    h = find(app)
    assert owned(app, h)
    ratio = user.GetDpiForWindow(h) / 96
    assert user.SetWindowPos(h, None, 0, 0, int(1490*ratio), int(860*ratio), 0x16)
    time.sleep(.35)
    for index, marker in [(1, '구간 시작'), (2, '모델별 역할'), (3, '최근 35일'),
                          (4, '제공사 합계'), (5, '선택 기간 내 이전 시도 기준'),
                          (6, 'PC 자원 · 2초마다 갱신'), (0, '제공사 합계')]:
        point = int((190 + 104*index)*ratio) + (int(30*ratio) << 16)
        for msg in (0x201, 0x202):
            assert owned(app, h) and user.PostMessageW(h, msg, int(msg == 0x201), point)
        await_text(app, marker)
        if index == 5:
            click(app, '역할 배정')
            await_text(app, '현재 캔버스 초안')
            click(app, '모델 비교 및 배정')
            find(app, '비용 예상')
            click(app, '플랜 사용량')
            expand_usage(app)
            find(app, '역할 배정')
        if index == 6:
            time.sleep(2.3)
            assert 'PC 자원' in body(app)
    print('PASS seven native dashboard tabs and resource sampling', flush=True)


def usage_controls(app):
    click(app, '실행 목록')
    click(app, '사용량')
    expand_usage(app)
    await_text(app, '제공사 합계')
    assert '선택한 기간과 범위에 기록이 없습니다.' in body(app)
    dashboard_tabs(app)
    click(app, '필터')
    await_text(app, 'YYYY-MM-DD')
    choose(app, '현재 실행')
    choose(app, 'ollama')  # Filter only, no provider call.
    choose(app, '24시간')
    click(app, '적용')
    await_text(app, '현재 실행  ·  ollama')
    choose(app, '시도 횟수')
    for tab, marker in [
        ('타임라인', '구간 시작 · 시도 합계'),
        ('역할 매트릭스', '모델별 역할 분포'),
        ('35일 히트맵', '최근 35일'),
        ('작업 계획', '선택 기간 내 이전 시도 기준'),
        ('호출 상세', '최근 시도 250건'),
    ]:
        choose(app, tab)
        click(app, '조회 · 갱신')
        await_text(app, marker)
        assert '현재 실행  ·  ollama' in body(app)
    click(app, '초기화')
    await_text(app, '전체 기록  ·  전체 제공사')
    click(app, '한도 조회')
    find(app, '지금 조회')  # Never invoke this confirmed provider action.
    await_text(app, '계정 한도 · 주간')
    choose(app, '5시간')
    click(app, '새로고침')  # Re-render only the process-local cache.
    await_text(app, '계정 한도 · 5시간')
    assert all(name + '  조회 전' in body(app) for name in ('codex', 'claude', 'ollama'))
    click(app, '돌아가기')
    expand_usage(app)
    find(app, '필터')
    click(app, '현재 실행')
    find(app, '개입 · 관리')
    print('PASS usage filters -> charts -> cached limits -> live run; no provider calls', flush=True)


def advanced_controls(app, cli):
    # Real canvas shortcut and native form, no draft import and no API call.
    user.SetThreadDpiAwarenessContext(c.c_void_p(-4))  # Per-monitor DPI v2.
    find(app, '스킬 관리')
    time.sleep(0.45)
    h = find(app)
    user.GetDpiForWindow.argtypes = [w.HWND]
    scale = user.GetDpiForWindow(h) / 96
    xy = int(134 * scale) + (int(75 * scale) << 16)
    assert owned(app, h)
    for msg in (0x201, 0x202):
        assert user.PostMessageW(h, msg, int(msg == 0x201), xy)
    find(app, '추가')
    choose(app, '조건 분기')
    click(app, '취소')
    click(app, '캔버스')
    click(app, '새 캔버스')
    find(app, '새로 만들기')
    choose(app, '질문 → 조건 분기 → 구현 경로 선택')
    text(app, 'Change answer to 2 in app.py')
    confirm(app, '새로 만들기')
    await_text(app, '노드를 더블 클릭')
    click(app, '파일 선택')
    click(app, '코드 지정')
    click(app, '캔버스')
    click(app, '고급 구성')
    click(app, '자동 정렬')
    click(app, '포트 연결')
    find(app, '포트 선택')
    choose(app, '조건 분기 · no → 구조 개선 · when')
    click(app, '연결 편집')
    click(app, '연결 해제')
    click(app, '포트 연결')
    find(app, '포트 선택')
    choose(app, 'd3 · 조건 분기', 0)
    choose(app, 'd5 · 구조 개선', 1)
    click(app, '포트 선택')
    find(app, '연결')
    choose(app, '거짓 · no → 실행 조건 · when')
    click(app, '연결')
    await_text(app, '노드를 더블 클릭')
    choose(app, '6   구조 개선')
    click(app, '노드 편집')
    click(app, '반영 · 모델 비교')
    await_text(app, '같은 프로젝트')
    click(app, '캔버스')
    click(app, '저장')
    click(app, '저장')
    click(app, '실행 준비')
    confirm(app, '실행 시작')
    click(app, '분기 응답')
    find(app, '응답 등록')
    text(app, '구조 개선')
    confirm(app, '응답 등록')
    run = cli('list').split('\t')[0]
    snapshot = cli('status', run)
    rows = [s.split('\t') for s in snapshot.splitlines()[1:]]
    assert any('codex' in row and 'skipped' in row for row in rows), snapshot[:1400]
    assert any('claude' in row and 'ready' in row for row in rows), snapshot[:1400]
    click(app, '팀 협업')
    find(app, '전체 대화')
    click(app, '노드로')
    click(app, '변경 검토')
    find(app, '누적 리뷰')
    click(app, '노드 편집')
    print('PASS native toolbar -> visual branch -> ports -> save -> start -> answer -> Claude ready, Codex skipped', flush=True)


def detail_controls(app, cli):
    find(app, '실행 검토')
    click(app, '환경 설정')
    settings = find(app, dialog='#32770')
    post(app, settings, 0x111, 111)  # Stage English.
    post(app, settings, 0x111, 2)    # Cancel, retaining the original language.
    find(app, '실행 검토')
    click(app, '캔버스')
    find(app, '새 캔버스')
    click(app, '새 캔버스')
    find(app, '새로 만들기')
    picker = edits(app, True)[0]
    assert owned(app, picker) and send(picker, 12, 0, c.create_unicode_buffer('로컬 모델 팀'))
    click(app, '○    로컬 모델 팀\r\n02  /  25')
    boxes = combo_boxes(app)
    assert len(boxes) == 1 and owned(app, boxes[0])
    result = c.c_size_t()
    assert user.SendMessageTimeoutW(boxes[0], 0x0147, 0, 0, 2, 1000, c.byref(result))
    assert result.value == 1, 'List selection must update the canonical combo'
    click(app, '새로 만들기')
    dialog = find(app, dialog='#32770')
    post(app, dialog, 0x111, 7)
    find(app, '새로 만들기')
    click(app, '관리 창 닫기')
    for label, marker in [('실행 목록', '저장된 실행이 없습니다'), ('스킬 관리', '등록 0개'),
                          ('개인 봇', '일정으로 시작한'), ('휴대폰 연결', '원격 제어 꺼짐'), ('프로젝트', '기억한 폴더')]:
        click(app, label)
        find(app, '관리 창 닫기')
        await_text(app, marker)
        assert 'OTHER_DAEMON' not in body(app)
        click(app, '관리 창 닫기')
        await_text(app, '노드를 더블 클릭')
    assert not cli('list').strip()
    print('PASS settings cancel, template filter, card selection, confirmation cancel and management panels', flush=True)


def composer_controls(app, project, cli):
    find(app, '실행 검토')
    user.SetThreadDpiAwarenessContext(c.c_void_p(-4))
    user.GetDpiForWindow.argtypes = [w.HWND]
    user.SetWindowPos.argtypes = [w.HWND, w.HWND, c.c_int, c.c_int, c.c_int, c.c_int, w.UINT]
    h = find(app)
    ratio = user.GetDpiForWindow(h) / 96
    assert owned(app, h) and user.SetWindowPos(h, None, 0, 0, int(1310*ratio), int(800*ratio), 0x16)
    time.sleep(.35)
    values = [str(project), 'app.py', '', 'Change answer to 2 in app.py', '']
    fields = edits(app, True)
    assert len(fields) == len(values)
    for control, value in zip(fields, values):
        assert owned(app, control) and send(control, 12, 0, c.create_unicode_buffer(value))
    click(app, '명령  Ctrl+K')
    find(app, '검색')
    text(app, 'canvas')
    click(app, '워크플로우 캔버스   Alt+2')
    find(app, '스킬 관리')
    click(app, '새 실행')
    find(app, '실행 검토')
    assert len(edits(app, True)) == len(values)
    for control, value in zip(edits(app, True), values):
        buf = c.create_unicode_buffer(1024)
        assert owned(app, control)
        send(control, 13, len(buf), buf)
        assert buf.value == value, 'Form changed during navigation'
    click(app, '실행 검토')
    find(app, '실행 시작')
    await_text(app, 'app.py')
    assert not cli('list').strip(), 'Review unexpectedly started a run'
    print('PASS new run -> command search -> canvas -> retained draft -> review only', flush=True)


def request_controls(cli, project):
    guide = Path(__file__).resolve().parents[2] / 'host' / 'WORKFLOW.md'
    graph = json.loads(guide.read_text(encoding='utf-8').split('```json', 1)[1].split('```', 1)[0])
    workspace = next(n['config'] for n in graph['nodes'] if n['kind'] == 'Workspace')
    workspace['dir'] = str(project)
    (project / 'example.txt').write_text('example\n', encoding='utf-8')
    data = json.dumps(graph).encode('utf-8')
    assert 'Which route?' in cli('flow', 'run', '-', '--preview', payload=data)
    assert not cli('ls', '--all')
    run = cli('flow', 'run', '-', payload=data)
    assert len(run) == 32 and run in cli('ls')
    assert 'question' in cli('watch', run)
    rows = [row.split('\t') for row in cli('status', run, 'tui').splitlines()[1:]]
    question = next(row for row in rows if row[1] == 'question')
    assert 'Which route?' in question[14] and question[13] == 'Human'
    assert 'generation' in json.loads(cli('decision', run))
    assert run in cli('tui', payload=b'ls\nquit\n')
    cli('answer', run, question[0], 'docs', question[8])
    receipts = cli('outbox', 'all')
    assert 'Which route?' not in receipts
    key = next(r['id'] for r in json.loads(receipts) if r['action'] == 'answer' and r['state'] == 'completed')
    assert json.loads(cli('request', key))['run'] == run
    return run, key, cli('outbox', 'reserve', 'cancel', run)


def main(launcher):
    print('BEGIN isolated native smoke', flush=True)
    renderer = launcher.parent / 'dist' / 'DayDream-Native-windows-x64.exe'
    assert launcher.name.lower() == 'daydream.exe' and renderer.is_file()
    with tempfile.TemporaryDirectory(prefix='dd-rust-ui-') as work:
        root = Path(work)
        # Do not inherit API keys, login locations, service endpoints or proxy settings.
        env = dict(SystemRoot=os.environ['SystemRoot'], WINDIR=os.environ['SystemRoot'],
                   TEMP=work, TMP=work, USERPROFILE=work, APPDATA=work,
                   LOCALAPPDATA=work, AC_HOME=str(root / 'profile'),
                   PATH=os.path.join(os.environ['SystemRoot'], 'System32'),
                   DD_NATIVE_CORE='1', DD_WORKBENCH='0', DD_OPEN_RUN='')
        project = root / '한글 프로젝트'
        project.mkdir()
        target = project / 'app.py'
        target.write_bytes(b'answer = 1\r\n')
        def cli(*args, payload=None):
            print('  RPC', args[0], flush=True)
            result = subprocess.run([launcher, *args], capture_output=True, input=payload,
                                    stdin=subprocess.DEVNULL if payload is None else None,
                                    cwd=work, env=env, timeout=40)
            assert result.returncode == 0, (args[0], result.returncode, result.stderr[:200])
            return result.stdout.decode('utf-8').rstrip('\n')
        app = None
        service = None
        endpoint = root / 'profile' / '.native-v1' / 'endpoint'
        try:
            assert 'verified' in cli('doctor')
            # Keep a handle to this fixture's own service in case the
            # transport fails. Never identify or close a process by name.
            service = subprocess.Popen([launcher, 'serve'], env=env, cwd=work,
                                       stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            for _ in range(300):
                if endpoint.exists() or service.poll() is not None:
                    break
                time.sleep(.1)
            if service.poll() is not None:
                raise AssertionError(('service', service.communicate()[1][:200]))
            assert endpoint.exists(), 'Temporary service did not start'
            assert not cli('list').strip()
            if '--requests' in sys.argv:
                run, key, pending = request_controls(cli, project)
                cli('down')
                service.wait(timeout=10)
                service = subprocess.Popen([launcher, 'serve'], env=env, cwd=work,
                                           stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                for _ in range(300):
                    if endpoint.exists() or service.poll() is not None:
                        break
                    time.sleep(.05)
                assert endpoint.exists() and service.poll() is None
                assert json.loads(cli('request', key))['state'] == 'completed'
                assert json.loads(cli('outbox', 'inspect', pending))['state'] == 'not_received'
                assert run in cli('ls') and not cli('status', run).startswith('cancelled')
                print('PASS CLI, TUI fallback, restart, receipt recovery without replay', flush=True)
                return
            print('  Opening packaged renderer', flush=True)
            if '--compose' in sys.argv or '--details' in sys.argv:
                app = subprocess.Popen([renderer, '--standalone'], env=env, cwd=work,
                                       stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                if '--details' in sys.argv:
                    detail_controls(app, cli)
                else:
                    composer_controls(app, project, cli)
                return
            app = subprocess.Popen([renderer, '--standalone', project], env=env, cwd=work,
                                   stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            await_text(app, '노드를 더블 클릭')
            if '--advanced' in sys.argv:
                advanced_controls(app, cli)
                post(app, find(app), 0x10)
                assert app.wait(timeout=8) == 0
                return
            click(app, '노드 편집')
            print('  Editing the default input node', flush=True)
            find(app, '변경 반영')
            # Name, task, call limit and optional required test IDs.
            fields = edits(app, True)
            assert len(fields) == 4
            assert owned(app, fields[1]) and send(fields[1], 12, 0, c.create_unicode_buffer('Change answer to 2 in app.py'))
            click(app, '변경 반영')
            click(app, '파일 선택')
            click(app, '코드 지정')
            click(app, '캔버스')
            click(app, '저장')
            click(app, '저장')
            click(app, '실행 준비')
            confirm(app, '실행 시작')
            find(app, '작업 내용')
            run = cli('list').split('\t')[0]
            assert len(run) == 32
            print('PASS generated graph -> local service -> visible live inspector', flush=True)
            click(app, '캔버스')
            find(app, '참여 CLI')
            click(app, '참여 CLI')
            find(app, '작업 내용')
            assert cli('list').split('\t')[0] == run
            print('PASS live role -> linked canvas -> same run and participating role', flush=True)
            click(app, '개입 · 관리')
            click(app, '질문 · 응답')
            find(app, '질문 등록')
            text(app, 'Question fixture')
            confirm(app, '질문 등록')
            find(app, '질문 응답')
            assert 'Question fixture' in body(app)
            click(app, '질문 응답')
            find(app, '응답 등록')
            text(app, 'Fixture answer')
            confirm(app, '응답 등록')
            click(app, '작업 내용')
            find(app, '노드로')
            assert 'Fixture answer' in body(app)
            click(app, '노드로')
            print('PASS targeted question -> answer -> role context', flush=True)

            def complete(note):
                click(app, '결과 전달')
                find(app, '확정 · 전달')
                text(app, note)
                confirm(app, '확정 · 전달')
            complete('Fixture plan')
            find(app, '사본 편집')
            post(app, find(app), 0x100, 0x25)  # Left in this live canvas
            await_text(app, '노드  d2    시도  #')
            click(app, '개입 · 관리')
            click(app, '전체 출력')
            await_text(app, 'Fixture plan')
            click(app, '노드로')
            await_text(app, '노드  d2    시도  #')
            post(app, find(app), 0x100, 0x27)
            await_text(app, '노드  d3    시도  #')
            print('PASS live canvas selection -> matching participant output -> next role', flush=True)
            click(app, '사본 편집')
            click(app, '파일 열기')
            find(app, '사본에 반영')
            text(app, 'answer = 2\r\n')
            confirm(app, '사본에 반영')
            assert target.read_bytes() == b'answer = 1\r\n'
            complete('Implementation proposal')
            complete('Manual test proposal')
            complete('Fixture manual check')
            complete('Review fixture')
            await_text(app, '노드  d7    시도  #')
            post(app, find(app), 0x100, 0x25)
            await_text(app, '노드  d6    시도  #')
            before = cli('status', run)
            assert before.startswith('review\t')
            click(app, '개입 · 관리')
            click(app, '자동 · 재실행')
            confirm(app, '여기부터 다시')
            find(app, '확인 후 진행')
            assert '기존 승인 무효화' in body(app) and '리뷰 (d6)' in body(app)
            assert cli('status', run).startswith('review\t'), 'Preview must preserve the current review'
            confirm(app, '확인 후 진행')
            find(app, '결과 전달')
            after = cli('status', run)
            assert after.startswith('ready\t') and 'd6\tready\t' in after
            assert before.splitlines()[7].split('\t')[8] != after.splitlines()[7].split('\t')[8]
            complete('Refreshed review fixture')
            print('PASS rewind an actual reviewer, rotate attempt and renew approval step', flush=True)
            click(app, '변경 검토')
            find(app, '승인 · 적용')
            assert 'answer = 2' in body(app)
            confirm(app, '승인 · 적용')
            find(app, '변경 검토')
            assert target.read_bytes() == b'answer = 2\r\n'
            click(app, '변경 검토')
            confirm(app, 'Undo')
            find(app, '변경 검토')
            assert target.read_bytes() == b'answer = 1\r\n'
            assert cli('status', run).startswith('undone\t')
            print('PASS isolated edit -> manual results -> review -> approval -> Undo', flush=True)
            session_controls(app, cli, run)
            usage_controls(app)
            assert target.read_bytes() == b'answer = 1\r\n'
            click(app, '현황 · Alt+7')
            find(app, '원격 연결')
            click(app, '봇 · 일정')
            find(app, '전체 예약 중지')
            click(app, '현황 · 기록')
            click(app, '원격 연결')
            find(app, '연결 켜기')
            assert cli('mobile', 'status').startswith('off')
            print('PASS management panels; pairing and schedules stay off', flush=True)
            skill = root / 'fixture.md'
            skill.write_text('Scoped test guidelines', encoding='utf-8')
            click(app, '새 캔버스')
            find(app, '새로 만들기')
            choose_local_template(app)
            text(app, 'Check the included guidelines')
            confirm(app, '새로 만들기')
            click(app, '파일 선택')
            click(app, '코드 지정')
            click(app, '캔버스')
            click(app, '실행 준비')
            click(app, '자료 · 로컬')
            # The local template must be restricted before any material is attached.
            find(app, '로컬 전용 끄기')
            assert '로컬 전용 · Ollama / LM Studio' in body(app)
            click(app, '새 자료')
            find(app, '내용 확인')
            inputs = edits(app, True)
            assert len(inputs) == 2
            for h, value in zip(inputs, ('fixture', str(skill))):
                assert owned(app, h) and send(h, 12, 0, c.create_unicode_buffer(value))
            click(app, '내용 확인')
            find(app, '승인 · 등록')
            assert 'Scoped test guidelines' in body(app)
            confirm(app, '승인 · 등록')
            confirm(app, '노드에 연결')
            find(app, '연결 해제')
            click(app, '캔버스')
            click(app, '저장')
            click(app, '저장')
            click(app, '실행 준비')
            confirm(app, '실행 시작')
            click(app, '작업 내용')
            find(app, '노드로')
            assert 'Scoped test guidelines' in body(app)
            click(app, '노드로')
            click(app, '개입 · 관리')
            click(app, '자동 · 재실행')
            find(app, '로컬 자동 진행')
            click(app, '노드로')
            skill.write_text('Modified guidelines', encoding='utf-8')
            click(app, '작업 내용')
            find(app, '작업 내용')
            assert 'RESOURCE_REVIEW_REQUIRED' in body(app)
            print('PASS explicit local-only resource binding, change blocks stale resource', flush=True)
            post(app, find(app), 0x10)
            app.wait(timeout=8)
            assert app.returncode == 0
        except Exception:
            if app and app.poll() is None:
                print('Disposable fixture page:', body(app)[:450], file=sys.stderr)
            raise
        finally:
            if app and app.poll() is None:
                app.kill()
                app.wait()
            if service and service.poll() is None:
                try:
                    if endpoint.exists():
                        cli('down')
                    service.wait(timeout=8)
                finally:
                    if service.poll() is None:
                        service.kill()
                        service.wait()


if __name__ == '__main__':
    main(Path(sys.argv[1]).resolve())

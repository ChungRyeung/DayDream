# A process-local Windows acceptance check. No desktop-wide input, clipboard,
# screenshots, profile reads or provider commands. Requires a one-run fixture.
param(
    [Parameter(Mandatory=$true)][int]$ChildId,
    [Parameter(Mandatory=$true)][ValidateSet('open','resume','review','undo')][string]$Mode,
    [string]$Fixture,
    [string]$Run,
    [string]$ReviewHash
)
$ErrorActionPreference = 'Stop'
$review = $Mode -in @('review','undo')
if ($review) {
    $testRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..\test')).Path
    if ($Fixture -cnotmatch '^m3-review-[A-Za-z0-9]{6}$' -or
        $Run -cnotmatch '^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$' -or
        $ReviewHash -cnotmatch '^[a-f0-9]{64}$') { throw 'Expected disposable review fixture' }
    $tempRoot = Join-Path $testRoot $Fixture
    $work = Join-Path $tempRoot 'work'
    foreach ($path in @($testRoot,$tempRoot,$work,(Join-Path $work 'sum.mjs'),(Join-Path $work 'sum.test.mjs'))) {
        $item = Get-Item -LiteralPath $path -Force
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected fixture link' }
    }
}
$expected = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..\dist\DayDream-Native-windows-x64.exe')).Path
$process = Get-Process -Id $ChildId -ErrorAction Stop
if ($process.Path -ne $expected) { throw 'Unexpected native executable' }
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Text;
using System.Threading;
using System.Runtime.InteropServices;

public static class WorkbenchFixture {
    delegate bool Callback(IntPtr h, IntPtr data);
    [StructLayout(LayoutKind.Sequential)]
    struct ThreadInfo {
        public uint size,flags;
        public IntPtr active,focus,capture,menu,move,caret;
        public int left,top,right,bottom;
    }
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread,ref ThreadInfo info);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, Callback f, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumWindows(Callback f, IntPtr data);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder text, int capacity);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
    [DllImport("user32.dll",EntryPoint="GetWindowLongW")] static extern int GetWindowLong(IntPtr h, int index);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr GetDlgItem(IntPtr h, int id);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr h, uint msg, UIntPtr w, StringBuilder text, uint flags, uint ms, out UIntPtr result);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern bool PostMessage(IntPtr h, uint msg, UIntPtr w, IntPtr l);
    static uint owner;
    static bool Owned(IntPtr h) {
        uint pid;
        return h!=IntPtr.Zero && GetWindowThreadProcessId(h,out pid)!=0 && pid==owner && IsWindowVisible(h);
    }
    static bool Class(IntPtr h, string name) {
        if(!Owned(h)) return false;
        var text=new StringBuilder(128);
        return GetClassName(h,text,128)>0 && String.Equals(name,text.ToString(),StringComparison.OrdinalIgnoreCase);
    }
    static string Caption(IntPtr h) {
        var b=new StringBuilder(16384);
        UIntPtr result;
        return SendMessageTimeout(h,0xD,(UIntPtr)b.Capacity,b,2,300,out result)==IntPtr.Zero?"":b.ToString();
    }
    static IntPtr Find(IntPtr parent,Func<IntPtr,bool> match) {
        IntPtr found=IntPtr.Zero;
        Callback cb=(h,d)=>{
            if(!Owned(h)||!match(h))return true;
            found=h;
            return false;
        };
        if(parent==IntPtr.Zero)EnumWindows(cb,IntPtr.Zero);
        else EnumChildWindows(parent,cb,IntPtr.Zero);
        return found;
    }
    static IntPtr Wait(IntPtr container,Func<IntPtr,bool> match,string step) {
        var watch=Stopwatch.StartNew();
        // Only the receipt can require a full local checker and flushed
        // backups. Wait for the same request, never click the action again.
        long limit=step=="result receipt"?12000:4000;
        while(watch.ElapsedMilliseconds<limit) {
            var found=Find(container,match);
            if(found!=IntPtr.Zero)return found;
            Thread.Sleep(45);
        }
        throw new InvalidOperationException("Fixture control timeout at "+step);
    }
    static IntPtr Button(IntPtr parent,string label) {
        return Wait(parent,h=>Class(h,"Button")&&IsWindowEnabled(h)&&Caption(h).Trim()==label,label);
    }
    static void Press(IntPtr h) {
        if(!Class(h,"Button")||!IsWindowEnabled(h)||!PostMessage(h,0xF5,UIntPtr.Zero,IntPtr.Zero))
            throw new InvalidOperationException("Fixture button unavailable");
    }
    static void Body(IntPtr window,string step,params string[] expected) {
        Wait(window,h=>{
            if(!Class(h,"Edit")||(GetWindowLong(h,-16)&0x804)!=0x804)return false;
            string text=Caption(h);
            return Array.TrueForAll(expected,text.Contains);
        },step);
    }
    public static void Review(uint processId,bool undo,string path,string run,string hash) {
        owner=processId;
        var window=Wait(IntPtr.Zero,h=>Class(h,"DayDream.Native.Preview"),"window");
        string confirmText;
        if(!undo) {
            var open=Button(window,"선택한 실행 열기");
            Body(window,"isolated run",run.Substring(0,8)+"  waiting_approval  "+path);
            Press(open);
            Wait(window,h=>Class(h,"Static")&&Caption(h).Contains("실행 현황"),"run overview");
            Press(Button(window,"변경 검토"));
            Body(window,"final diff",path,run,hash,"원본 대비 최종 변경 전체","sum.mjs","sum.test.mjs",
                "최종 검사  ·  passed","필수  review  approved");
            Press(Button(window,"승인 조건 확인"));
            Body(window,"reviewed inputs",path,run,hash,"sum.mjs","sum.test.mjs");
            Press(Button(window,"승인 및 적용"));
            confirmText=path+"\n검토한 파일 2개를 백업하고 원본에 적용할까요?\n최종 지문 "+hash;
        } else {
            Body(window,"applied receipt",path,run,hash,"applied","백업");
            Press(Button(window,"Undo 검토"));
            Body(window,"restore scope",path,hash,"복원할 파일","sum.mjs","sum.test.mjs");
            Press(Button(window,"백업으로 복원"));
            confirmText="선택한 2개 파일을 적용 직전 상태로 되돌릴까요?\n"+path;
        }
        var confirm=Wait(IntPtr.Zero,h=>Class(h,"#32770")&&GetWindow(h,4)==window,"owned confirmation");
        Wait(confirm,h=>Class(h,"Static")&&Caption(h).Replace("\r\n","\n")==confirmText,"isolated review confirmation");
        Press(GetDlgItem(confirm,6));
        Body(window,"result receipt",path,run,hash,undo?"undone":"applied");
    }
    public static void Run(uint processId,bool resume) {
        owner=processId;
        var window=Wait(IntPtr.Zero,h=>Class(h,"DayDream.Native.Preview"),"window");
        var open=Button(window,"선택한 실행 열기");
        // Refuse every window except the known single-run local test profile.
        Wait(window,h=>Class(h,"ComboBox")&&Caption(h).Contains("M3 local fixture"),"local fixture");
        Press(open);
        Wait(window,h=>Class(h,"Static")&&Caption(h).Contains("실행 현황"),"run overview");
        Press(Button(window,"참여 CLI"));
        Press(Button(window,resume?"이어받기":"CLI 연결"));
        var confirm=Wait(IntPtr.Zero,h=>Class(h,"#32770")&&GetWindow(h,4)==window,"owned confirmation");
        string prompt=resume?"이 터미널의 입력권을 가져올까요?":"이 역할의 CLI를 열까요?";
        Wait(confirm,h=>Class(h,"Static")&&Caption(h).Contains(prompt),"fixture CLI confirmation");
        Press(GetDlgItem(confirm,6));
        Press(Button(window,"직접 입력"));
        Button(window,"Enter 보내기");
        var edit=Wait(window,h=>Class(h,"Edit")&&IsWindowEnabled(h)&&(GetWindowLong(h,-16)&0x804)==0,"terminal field");
        // The direct editor only flushes when focused. Send a click directly
        // to this one control; never move the desktop mouse or inject global keys.
        if(!PostMessage(edit,0x201,(UIntPtr)1,(IntPtr)0x50005)||!PostMessage(edit,0x202,UIntPtr.Zero,(IntPtr)0x50005))
            throw new InvalidOperationException("Cannot activate fixture field");
        Thread.Sleep(480);
        uint pid;
        uint thread=GetWindowThreadProcessId(edit,out pid);
        var info=new ThreadInfo {size=(uint)Marshal.SizeOf(typeof(ThreadInfo))};
        if(thread==0||pid!=owner||!GetGUIThreadInfo(thread,ref info)||info.focus!=edit)
            throw new InvalidOperationException("Fixture editor lacks focus");
        if(!Class(edit,"Edit")||!IsWindowEnabled(edit)||!PostMessage(edit,0x102,(UIntPtr)(resume?90:75),(IntPtr)1))
            throw new InvalidOperationException("Fixture input field unavailable");
    }
}
'@
$process.Refresh()
if ($process.HasExited -or $process.Path -ne $expected) { throw 'Test process has exited' }
if ($review) {
    [WorkbenchFixture]::Review($ChildId, ($Mode -eq 'undo'), $work, $Run, $ReviewHash)
} else {
    [WorkbenchFixture]::Run($ChildId, ($Mode -eq 'resume'))
}

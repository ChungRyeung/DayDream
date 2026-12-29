# Launch a disconnected workbench. Only send messages to the child window.
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class M4Screen {
 delegate bool Find(IntPtr h,IntPtr ctx);
 [DllImport("user32.dll")] static extern bool EnumWindows(Find f, IntPtr q);
 [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s,int n);
 [DllImport("user32.dll",EntryPoint="GetWindowLongW")] public static extern int Style(IntPtr h,int n);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern bool PostMessage(IntPtr h,uint msg,UIntPtr w,IntPtr l);
 [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
 [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr h);
 public static IntPtr Window(uint child,string name) {
   IntPtr found=IntPtr.Zero;
   EnumWindows((h,q)=>{
     uint p;
     if(GetWindowThreadProcessId(h,out p)==0||p!=child)return true;
     var s=new StringBuilder(100);
     if(GetClassName(h,s,100)>0&&s.ToString()==name){found=h;return false;}
     return true;
   },IntPtr.Zero);
   return found;
 }
 public static void Send(uint child,IntPtr target,uint message,uint key,int point) {
   uint p;
   if(target==IntPtr.Zero||GetWindowThreadProcessId(target,out p)==0||p!=child||
     !PostMessage(target,message,(UIntPtr)key,(IntPtr)point))throw new Exception("Child message failed");
 }
}
'@
[void][M4Screen]::SetThreadDpiAwarenessContext(-4)
$root=(Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$exe=Join-Path $root 'dist\DayDream-Native-windows-x64.exe'
if ((Get-FileHash -Algorithm SHA256 -LiteralPath $exe).Hash -ne (Get-Content -Raw "$exe.sha256").Trim()){throw 'Build digest mismatch'}
$frame=(node (Join-Path $PSScriptRoot 'frames.mjs')) -join [char]10
if($LASTEXITCODE -ne 0 -or !$frame){throw 'Fixtures failed'}
$p=[Diagnostics.ProcessStartInfo]::new($exe,'--workbench')
$p.UseShellExecute=$false
$p.RedirectStandardInput=$true
$p.RedirectStandardOutput=$true
$child=[Diagnostics.Process]::Start($p)
function Read-NativeFrame {
 $q=$child.StandardOutput.ReadLineAsync()
 if(!$q.Wait(4000)){throw 'No child response'}
 return $q.Result
}
function Find-NativeWindow([string]$Name){
 for($i=0;$i -lt 60;$i++){
  $h=[M4Screen]::Window($child.Id,$Name)
  if($h -ne 0){return $h}
  Start-Sleep -Milliseconds 70
 }
 throw "Missing window $Name"
}
try {
 $child.StandardInput.Write("H"+[char]9+"3"+[char]10)
 if((Read-NativeFrame) -ne "READY$([char]9)3"){throw 'Protocol'}
 $pages=$frame.Split('|')
 $child.StandardInput.Write($pages[0]+[char]10)
 Start-Sleep -Milliseconds 500
 $main=Find-NativeWindow 'DayDream.Native.Preview'
 [M4Screen]::Send($child.Id,$main,256,122,1)
 $pin=Find-NativeWindow 'DayDream.Native.PinnedTerminal'
 [M4Screen]::Send($child.Id,$pin,256,123,1)
 Start-Sleep -Milliseconds 250
 if(!([M4Screen]::Style($pin,-20) -band 8)){throw 'F12 did not pin'}
 [M4Screen]::Send($child.Id,$pin,256,13,1)
 if((Read-NativeFrame) -ne "PICK$([char]9)1$([char]9)0"){throw 'Wrong terminal'}
 Write-Output 'PASS F11, F12, same CLI selection'
 $child.StandardInput.Write($pages[1]+[char]10)
 Start-Sleep -Milliseconds 400
 $scale=[M4Screen]::GetDpiForWindow($main)/96
 $point=([int](48*$scale) -shl 16) + [int](98*$scale)
 [M4Screen]::Send($child.Id,$main,513,1,$point)
 [M4Screen]::Send($child.Id,$main,514,0,$point)
 if((Read-NativeFrame) -notmatch '^EDIT\t2\tadd\t0\t0\t0\t0$'){throw 'Toolbar did not route to draft'}
 Write-Output 'PASS canvas pointer action'
}finally{
 $child.StandardInput.Close()
 if(!$child.WaitForExit(2000)){$child.Kill()}
 $child.Dispose()
}

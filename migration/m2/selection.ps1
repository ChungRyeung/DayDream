# Only direct messages to a specific viewer child created by the local integration test.
# Never send global key input, read terminal text, or change system focus settings.
param([int]$ChildId,[int]$Expected)
$ErrorActionPreference = 'Stop'
$p = Get-Process -Id $ChildId -ErrorAction Stop
$exe = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..\dist\DayDream-Native-windows-x64.exe')).Path
if ($p.Path -ne $exe -or $Expected -lt 0 -or $Expected -gt 255) {throw 'Unexpected test process'}
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class CheckNativePick {
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out uint pid);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h,StringBuilder name,int cap);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr FindWindowEx(IntPtr p,IntPtr a,string cls,string name);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr h,uint m,UIntPtr w,IntPtr l,uint flags,uint ms,out UIntPtr result);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool PostMessage(IntPtr h,uint m,UIntPtr w,IntPtr l);
    static void Verify(IntPtr h, uint pid, string cls) {
        uint owner;
        var name=new StringBuilder(128);
        if(h==IntPtr.Zero || GetWindowThreadProcessId(h,out owner)==0 || owner!=pid ||
          GetClassName(h,name,128)==0 || !String.Equals(cls,name.ToString(),StringComparison.OrdinalIgnoreCase) || !IsWindowVisible(h))
            throw new InvalidOperationException("Viewer missing");
    }
    public static void Probe(IntPtr window,uint pid,uint selection) {
        Verify(window,pid,"DayDream.Native.Preview");
        UIntPtr result;
        if(SendMessageTimeout(window,0x100,(UIntPtr)0x77,IntPtr.Zero,2,2000,out result)==IntPtr.Zero)
            throw new InvalidOperationException("F8 timeout");
        var list=FindWindowEx(window,IntPtr.Zero,"LISTBOX",null);
        Verify(list,pid,"LISTBOX");
        if(SendMessageTimeout(list,0x188,UIntPtr.Zero,IntPtr.Zero,2,2000,out result)==IntPtr.Zero || result.ToUInt64()!=selection)
            throw new InvalidOperationException("Unexpected native selection");
        if(!PostMessage(list,0x100,(UIntPtr)0x1b,IntPtr.Zero) || !PostMessage(window,0x100,(UIntPtr)0x28,IntPtr.Zero))
            throw new InvalidOperationException("Failed to select adjacent node");
    }
}
'@
$p.Refresh()
[CheckNativePick]::Probe($p.MainWindowHandle,$ChildId,$Expected)

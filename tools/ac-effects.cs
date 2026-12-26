// One transaction per file, never a transaction spanning the user's project.
// No script or arbitrary command can be launched by this helper. It receives
// one validated effect on stdin. EOF, timeouts and process death abort the
// transaction before a commit. No fallback to an unconditional rename.
using System;
using System.IO;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;
using Handle = Microsoft.Win32.SafeHandles.SafeFileHandle;

internal static class Effects {
    const uint Read = 0x80000000, Write = 0x40000000, Delete = 0x10000;
    const uint Reparse = 0x00200000, Directory = 0x02000000, WriteThrough = 0x80000000;
    const uint ShareRead = 1, ShareWrite = 2, Open = 3, CreateNew = 1;
    const uint Normal = 0x80, Archive = 0x20, NotContentIndexed = 0x2000;
    const int Missing = 2, Sharing = 32, Locked = 33, TxConflict = 6800;
    const int SharedExit = 31, ChangedExit = 32, UnsupportedExit = 33;
    const int InvalidExit = 34, UnknownExit = 35, FailedExit = 36;
    const int TooLate = 37, NoSpaceExit = 38;
    const long UnixEpoch = 116444736000000000L;
    static int ByteLimit = 131072;
    static readonly IntPtr Zero = IntPtr.Zero;

    [DllImport("ktmw32.dll", SetLastError=true)]
    static extern Handle CreateTransaction(IntPtr attr, IntPtr uow, int options, int isolation, int isoFlags, int timeout, IntPtr desc);
    [DllImport("ktmw32.dll", SetLastError=true)]
    static extern bool CommitTransaction(Handle tx);
    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
    static extern Handle CreateFileW(string path, uint access, uint share, IntPtr attr, uint disposition, uint flags, IntPtr tpl);
    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
    static extern Handle CreateFileTransactedW(string path, uint access, uint share, IntPtr attr, uint disposition, uint flags,
        IntPtr tpl, Handle tx, IntPtr mini, IntPtr ext);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetFileInformationByHandle(Handle file, [Out] uint[] data);
    [StructLayout(LayoutKind.Sequential)]
    struct BasicInfo {
        public long Created, Accessed, Modified, Changed;
        public uint Attributes, Padding;
    }
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetFileInformationByHandle(Handle file, int kind, ref BasicInfo data, int length);
    [DllImport("kernel32.dll", SetLastError=true, EntryPoint="SetFileInformationByHandle")]
    static extern bool RenameByHandle(Handle file, int kind, byte[] data, int length);
    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
    static extern bool MoveFileTransactedW(string from, string to, IntPtr progress, IntPtr data, uint flags, Handle tx);
    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
    static extern bool DeleteFileTransactedW(string path, Handle tx);
    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
    static extern IntPtr FindFirstStreamW(string path, int level, [Out] byte[] data, int flags);
    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
    static extern bool FindNextStreamW(IntPtr find, [Out] byte[] data);
    [DllImport("kernel32.dll")]
    static extern bool FindClose(IntPtr find);

    sealed class Failure : Exception {
        internal int Exit;
        internal Failure(int exit) { Exit = exit; }
    }
    static void Check(bool accepted, int reason) { if (!accepted) throw new Failure(reason); }
    static int NativeError(int code) {
        if (code == 39 || code == 112) return NoSpaceExit;
        if (code == Sharing || code == Locked || code == TxConflict) return SharedExit;
        if (code == 80 || code == 183 || code == Missing) return ChangedExit;
        if (code == 50 || code == 1 || (code >= 6700 && code < 6900)) return UnsupportedExit;
        return FailedExit;
    }
    static void Require(bool accepted) {
        if (!accepted) throw new Failure(NativeError(Marshal.GetLastWin32Error()));
    }
    static uint[] Info(Handle file) {
        var data = new uint[13];
        Require(GetFileInformationByHandle(file, data));
        return data;
    }
    static string FileId(uint[] info) {
        return info[7] + ":" + (((ulong)info[11]<<32) | info[12]);
    }
    static string Hash(byte[] bytes) {
        using (var sha = SHA256.Create()) {
            return BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-","").ToLowerInvariant();
        }
    }
    // The caller mirrors this fingerprint with a Node bigint fstat.
    static string Identify(Handle file, string parent) {
        var info = Info(file);
        // TxF may set Archive on commit even when a staged file has it
        // cleared. Such a file cannot be faithfully restored by this writer.
        Check((info[0] & ~(Archive|NotContentIndexed)) == 0 && (info[0] & Archive)!=0 &&
              info[10] == 1 && info[8] == 0 && info[9] <= ByteLimit, InvalidExit);
        byte[] bytes = new byte[info[9]];
        using (var borrowed = new Handle(file.DangerousGetHandle(),false))
        using (var stream = new FileStream(borrowed,FileAccess.Read)) {
            int offset=0;
            while (offset < bytes.Length) {
                int n=stream.Read(bytes,offset,bytes.Length-offset);
                Check(n>0,ChangedExit);
                offset += n;
            }
            Check(stream.ReadByte()==-1,ChangedExit);
        }
        long modified = (((long)info[6]<<32)|info[5]) - UnixEpoch;
        return parent + ":" + FileId(info) + ":" + modified + ":" + Hash(bytes);
    }

    // Hold every directory on the route open, without FILE_SHARE_DELETE. No
    // junction traversal and no parent substitution while the effect is staged.
    static string PinParent(string path, List<Handle> pins) {
        var current = Path.GetPathRoot(path);
        Check(current.Length == 3 && current[1] == ':', InvalidExit);
        Check(new DriveInfo(current).DriveType == DriveType.Fixed && new DriveInfo(current).DriveFormat=="NTFS", UnsupportedExit);
        foreach (string part in Path.GetDirectoryName(path).Substring(3).Split('\\')) {
            Check(part!="" && part!="." && part!="..", InvalidExit);
            current = Path.Combine(current, part);
            var handle = CreateFileW(current, 0, ShareRead|ShareWrite, Zero, Open, Reparse|Directory, Zero);
            Require(!handle.IsInvalid);
            pins.Add(handle);
            var info=Info(handle);
            Check((info[0] & 0x410) == 0x10, InvalidExit);
        }
        return FileId(Info(pins[pins.Count-1]));
    }

    // Avoid silently removing a zone marker, named data or custom ACL.
    static void RegularFileOnly(string path) {
        var dacl=File.GetAccessControl(path,AccessControlSections.Access);
        Check(!dacl.AreAccessRulesProtected && dacl.GetAccessRules(true,false,typeof(System.Security.Principal.SecurityIdentifier)).Count==0,InvalidExit);
        var data=new byte[600];
        IntPtr search=FindFirstStreamW(path,0,data,0);
        Require(search!=new IntPtr(-1));
        try {
            var name=Encoding.Unicode.GetString(data,8,data.Length-8).Split('\0')[0];
            Check(name=="::$DATA",InvalidExit);
            Check(!FindNextStreamW(search,data) && Marshal.GetLastWin32Error()==38,InvalidExit);
        } finally { FindClose(search); }
    }

    // Record the security descriptor only as a fingerprint. A newly staged file
    // must inherit equivalent protection, including for cross-directory moves.
    static string Metadata(Handle file) {
        var info = Info(file);
        string security;
        using (var borrowed = new Handle(file.DangerousGetHandle(),false))
        using (var s = new FileStream(borrowed,FileAccess.Read)) {
            var acl = s.GetAccessControl();
            security = acl.GetSecurityDescriptorSddlForm(AccessControlSections.Owner|AccessControlSections.Group|AccessControlSections.Access);
        }
        return info[0]+":"+(((long)info[2]<<32)|info[1])+":"+(((long)info[6]<<32)|info[5])+":"+Hash(Encoding.UTF8.GetBytes(security));
    }
    static void Restore(Handle file, string wanted) {
        if (wanted=="-") return;
        var parts=wanted.Split(':');
        Check(parts.Length==4, InvalidExit);
        var data=new BasicInfo();
        data.Attributes=UInt32.Parse(parts[0]);
        data.Created=Int64.Parse(parts[1]);
        data.Modified=Int64.Parse(parts[2]);
        Check((data.Attributes & ~(Archive|NotContentIndexed))==0 &&
              (data.Attributes & Archive)!=0 && data.Created>0 && data.Modified>=0, InvalidExit);
        Check(SetFileInformationByHandle(file,0,ref data,Marshal.SizeOf(data)),InvalidExit);
    }
    static string Stage(Handle tx,string path,string parent,byte[] bytes,string wanted,out string metadata) {
        using(var h=CreateFileTransactedW(path,Read|Write,ShareRead,Zero,CreateNew,Reparse|WriteThrough,Zero,tx,Zero,Zero)) {
            Require(!h.IsInvalid);
            using(var s=new FileStream(h,FileAccess.ReadWrite)) {
                s.Write(bytes,0,bytes.Length);
                s.Flush(true);
            }
        }
        if (wanted!="-") {
            using(var h=CreateFileTransactedW(path,Read|Write,ShareRead,Zero,Open,Reparse,Zero,tx,Zero,Zero)) {
                Require(!h.IsInvalid);
                Restore(h,wanted);
            }
        }
        using(var h=CreateFileTransactedW(path,Read,ShareRead,Zero,Open,Reparse,Zero,tx,Zero,Zero)) {
            Require(!h.IsInvalid);
            string planned=Identify(h,parent);
            Check(planned.EndsWith(":"+Hash(bytes),StringComparison.Ordinal),InvalidExit);
            metadata=Metadata(h);
            if (wanted!="-") {
                var a=wanted.Split(':');
                var b=metadata.Split(':');
                Check(a[0]==b[0] && a[1]==b[1] && (a[2]=="0"||a[2]==b[2]) && a[3]==b[3],InvalidExit);
            }
            return planned;
        }
    }
    static string Temporary(string path) {
        return Path.Combine(Path.GetDirectoryName(path), ".ac-"+Guid.NewGuid().ToString("N")+".tmp");
    }

    static string Line() {
        string value = Console.ReadLine();
        Check(value!=null && value.Length<=(ByteLimit==131072?180000:11200000), InvalidExit);
        return value;
    }
    static int Apply(Handle tx, string path, string parent) {
        string expected = Line();
        string encoded = Line();
        string oldMetadata=Line(), wanted=Line(), metadata="-";
        bool existed = expected != parent+":absent";
        bool remove = encoded=="-";
        Check(existed || !remove, InvalidExit);
        string temporary = Temporary(path);
        string planned = parent+":absent";

        if (!remove) {
            var bytes=Convert.FromBase64String(encoded);
            Check(bytes.Length<=ByteLimit,InvalidExit);
            planned=Stage(tx,temporary,parent,bytes,wanted,out metadata);
        }
        // Ordinary shared reads (including the daemon's final scope check)
        // must still be possible while the effect intention is persisted.
        using(var before=CreateFileW(path,Read,ShareRead,Zero,Open,Reparse,Zero)) {
            if (before.IsInvalid) {
                int code=Marshal.GetLastWin32Error();
                if (code!=Missing || existed) throw new Failure(NativeError(code));
            } else {
                Check(existed && Identify(before,parent)==expected, ChangedExit);
                Check(oldMetadata=="-" || Metadata(before)==oldMetadata, ChangedExit);
                RegularFileOnly(path);
            }
            Console.WriteLine(planned+"|"+metadata);
            Console.Out.Flush();
            Check(Line()=="COMMIT",TooLate);
        }
        // Revalidate under the transaction's own write lock. A save during
        // the handle transition must not be overwritten. After this handle
        // closes the transaction still excludes writers until commit/abort.
        if (existed) {
            using(var old=CreateFileTransactedW(path,Read|Write|Delete,ShareRead,Zero,Open,Reparse,Zero,tx,Zero,Zero)) {
                Require(!old.IsInvalid);
                Check(Identify(old,parent)==expected, ChangedExit);
                Check(oldMetadata=="-" || Metadata(old)==oldMetadata, ChangedExit);
            }
            RegularFileOnly(path);
        }
        if (remove) Require(DeleteFileTransactedW(path,tx));
        else Require(MoveFileTransactedW(temporary,path,Zero,Zero,existed?1u:0u,tx));
        if (!CommitTransaction(tx)) return UnknownExit;
        return 0;
    }
    static void Preflight(bool probe) {
        int count=Int32.Parse(Line());
        Check(count>=1 && count<=(probe?64:32),InvalidExit);
        for (int i=0; i<count; i++) {
            string path=Encoding.Unicode.GetString(Convert.FromBase64String(Line()));
            string expected=Line();
            Check(Path.GetFullPath(path)==path, InvalidExit);
            var pins=new List<Handle>();
            try {
                string parent=PinParent(path,pins);
                if (probe) {
                    // No commit is possible in this branch. Even a terminated
                    // proof process cannot publish a file in the workspace.
                    using(var tx=CreateTransaction(Zero,Zero,0,0,0,15000,Zero)) {
                        Require(!tx.IsInvalid);
                        string observed;
                        Stage(tx,Temporary(path),parent,new byte[]{1},expected,out observed);
                    }
                    continue;
                }
                using(var file=CreateFileW(path,Read,ShareRead,Zero,Open,Reparse,Zero)) {
                    if (file.IsInvalid) {
                        int code=Marshal.GetLastWin32Error();
                        if (code!=Missing || expected!=parent+":absent") throw new Failure(NativeError(code));
                        Console.WriteLine("-");
                    } else {
                        Check(Identify(file,parent)==expected,ChangedExit);
                        RegularFileOnly(path);
                        Console.WriteLine(Metadata(file));
                    }
                }
            } finally { foreach(var p in pins)p.Dispose(); }
        }
    }
    static string DecodePath() {
        string path=Encoding.Unicode.GetString(Convert.FromBase64String(Line()));
        Check(Path.GetFullPath(path)==path,InvalidExit);
        return path;
    }
    static string Protection(string path) {
        var acl=System.IO.Directory.GetAccessControl(path);
        string descriptor=acl.GetSecurityDescriptorSddlForm(
            AccessControlSections.Owner|AccessControlSections.Group|AccessControlSections.Access);
        return Hash(Encoding.UTF8.GetBytes(descriptor));
    }
    // Do not publish a directory containing a new, missing or substituted item.
    // All names in this table came from the approved, bounded local manifest.
    static string InspectMember(string path, Handle h, string[] expected) {
        var info=Info(h);
        if (expected[0]=="D") {
            Check((info[0]&~(Archive|NotContentIndexed))==0x10 && FileId(info)==expected[1], ChangedExit);
            return info[0]+":"+(((long)info[2]<<32)|info[1])+":"+Protection(path);
        }
        Check(expected[0]=="F" && Identify(h,"-")=="-:"+expected[1] && Metadata(h)==expected[2], ChangedExit);
        RegularFileOnly(path);
        return "-";
    }
    static void InspectTree(string path, Handle h, Dictionary<string,string[]> items, bool publish) {
        string[] expected;
        Check(items.TryGetValue(path,out expected),ChangedExit);
        items.Remove(path);
        string actual=InspectMember(path,h,expected);
        if (expected[0]!="D") return;
        if (publish) Check(expected[2]==actual, ChangedExit);
        else Console.WriteLine(Convert.ToBase64String(Encoding.Unicode.GetBytes(path))+"|"+actual);
        foreach (var entry in System.IO.Directory.EnumerateFileSystemEntries(path)) {
            Check(items.ContainsKey(entry),ChangedExit);
            using (var child=CreateFileW(entry,Read,ShareRead,Zero,Open,Reparse|Directory,Zero)) {
                Require(!child.IsInvalid);
                InspectTree(entry,child,items,publish);
            }
        }
    }
    static void Relocate(bool publish,List<Handle> pins) {
        string source=DecodePath(), target=DecodePath();
        string from=PinParent(source,pins), to=PinParent(target,pins);
        Check(from==Line() && to==Line() && from.Split(':')[0]==to.Split(':')[0],ChangedExit);
        Check(Protection(Path.GetDirectoryName(source))==Protection(Path.GetDirectoryName(target)),InvalidExit);
        int count=Int32.Parse(Line());
        Check(count>0 && count<=256,InvalidExit);
        var items=new Dictionary<string,string[]>(StringComparer.Ordinal);
        for (int i=0;i<count;i++) {
            string entry=DecodePath();
            Check(entry==source || entry.StartsWith(source+"\\",StringComparison.Ordinal),InvalidExit);
            items.Add(entry,new string[]{Line(),Line(),Line()});
        }
        using (var h=CreateFileW(source,Read|Delete,ShareRead,Zero,Open,Reparse|Directory,Zero)) {
            Require(!h.IsInvalid);
            var matches=System.IO.Directory.GetFileSystemEntries(Path.GetDirectoryName(source),Path.GetFileName(source));
            Check(matches.Length==1 && matches[0]==source,ChangedExit);
            InspectTree(source,h,items,publish);
            Check(items.Count==0, ChangedExit);
            using(var other=CreateFileW(target,0,ShareRead|ShareWrite,Zero,Open,Reparse|Directory,Zero)) {
                Check(other.IsInvalid && Marshal.GetLastWin32Error()==Missing,ChangedExit);
            }
            if (!publish) return;
            // FILE_RENAME_INFO, x64. Zero ReplaceIfExists, null RootDirectory.
            // Rename the opened object in one operation, never copy and delete.
            byte[] name=Encoding.Unicode.GetBytes(target);
            byte[] data=new byte[20+name.Length+2];
            Buffer.BlockCopy(BitConverter.GetBytes(name.Length),0,data,16,4);
            Buffer.BlockCopy(name,0,data,20,name.Length);
            Require(RenameByHandle(h,3,data,data.Length));
        }
    }
    static int Main(string[] args) {
        var pins=new List<Handle>();
        try {
            if (args.Length==1 && (args[0]=="--asset" || args[0]=="--asset-preflight" ||
                 args[0]=="--relocate" || args[0]=="--plan-move")) ByteLimit=8*1024*1024;
            if (args.Length==1 && (args[0]=="--relocate" || args[0]=="--plan-move")) {
                Relocate(args[0]=="--relocate",pins); return 0;
            }
            if (args.Length==1 && (args[0]=="--preflight" || args[0]=="--asset-preflight" || args[0]=="--probe")) {
                Preflight(args[0]=="--probe"); return 0;
            }
            string path=Encoding.Unicode.GetString(Convert.FromBase64String(Line()));
            Check(Path.GetFullPath(path)==path, InvalidExit);
            string parent=PinParent(path,pins);
            using(var tx=CreateTransaction(Zero,Zero,0,0,0,15000,Zero)) {
                Require(!tx.IsInvalid);
                return Apply(tx,path,parent);
            }
        } catch (Failure e) { return e.Exit; }
          catch (IOException e) {
            int code = e.HResult & 0xffff;
            return code == 39 || code == 112 ? NoSpaceExit : FailedExit;
          }
          catch (EntryPointNotFoundException) { return UnsupportedExit; }
          catch (DllNotFoundException) { return UnsupportedExit; }
          catch (Exception) { return FailedExit; }
        finally { foreach (var p in pins) p.Dispose(); }
    }
}

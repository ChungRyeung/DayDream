// Build x64 with the Windows .NET Framework compiler, no NuGet dependencies.
// The control pipe belongs to the daemon. The target gets a separate stdin and
// inherits exactly three pipe handles, never our job handle or control pipe.
using System;
using System.IO;
using System.Text;
using System.Threading;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
using H = System.IntPtr;

internal static class JobWrap {
    const int Failed = 41, Unknown = 42, Stopped = 43, Incomplete = 44;
    const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
    const int JobObjectExtendedLimitInformation = 9, JobObjectBasicAccountingInformation = 1;
    const uint CREATE_NO_WINDOW = 0x8000000, CREATE_UNICODE_ENVIRONMENT = 0x400, EXTENDED_STARTUPINFO_PRESENT = 0x80000;
    const int PROC_THREAD_ATTRIBUTE_JOB_LIST = 0x2000D, PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x20002;
    const int STARTF_USESTDHANDLES = 0x100;

    // Native JOBOBJECT_EXTENDED_LIMIT_INFORMATION, x64. All other limits stay zero.
    [StructLayout(LayoutKind.Explicit, Size = 144)]
    struct Limits { [FieldOffset(16)] public uint LimitFlags; }
    [StructLayout(LayoutKind.Sequential)]
    struct Accounting {
        public long User, Kernel, PeriodUser, PeriodKernel;
        public uint PageFaults, Total, Active, Terminated;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct StartupInfoEx {
        public int cb;
        public H Reserved, Desktop, Title;
        public int X, Y, Width, Height, CharsX, CharsY, Fill, Flags;
        public short ShowWindow, ReservedCount;
        public H ReservedData, StdIn, StdOut, StdErr, Attributes;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo { public H Process, Thread; public uint Pid, Tid; }

    [DllImport("kernel32.dll", SetLastError = true)] static extern H CreateJobObjectW(H security, H name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(H job, int type, ref Limits value, int size);
    [DllImport("kernel32.dll")] static extern bool QueryInformationJobObject(H job, int type, out Accounting value, int size, H returned);
    [DllImport("kernel32.dll")] static extern bool TerminateJobObject(H job, uint code);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool InitializeProcThreadAttributeList(H list, int count, uint flags, ref H bytes);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool UpdateProcThreadAttribute(H list, uint flags, H key, H value, H bytes, H previous, H returned);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CreatePipe(out H read, out H write, H security, int size);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetHandleInformation(H handle, uint mask, uint flags);
    [DllImport("kernel32.dll")] static extern H GetStdHandle(int id);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(H handle);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(H handle, uint ms);
    [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(H handle, out uint code);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcessW(string exe, StringBuilder command, H p, H t, bool inherit,
        uint flags, byte[] env, string cwd, ref StartupInfoEx info, out ProcessInfo process);

    static void Require(bool ok, string step) {
        if (!ok) throw new IOException(step + " Win32=" + Marshal.GetLastWin32Error());
    }

    static byte[] Field(BinaryReader reader, int maxBytes) {
        int count = reader.ReadInt32();
        if (count < 0 || count > maxBytes) throw new InvalidDataException();
        byte[] data = reader.ReadBytes(count);
        if (data.Length != count) throw new EndOfStreamException();
        return data;
    }

    // This single-use process owns the native allocations up to process exit.
    static void Attribute(H list, int key, params H[] values) {
        int size = values.Length * H.Size;
        H ptr = Marshal.AllocHGlobal(size);
        Marshal.Copy(values, 0, ptr, values.Length);
        Require(UpdateProcThreadAttribute(list, 0, (H)key, ptr, (H)size, H.Zero, H.Zero), "Attribute");
    }

    static volatile bool stop, inputOk;
    static int Main() {
        bool started = false;
        H job = H.Zero;
        try {
            if (H.Size != 8) return Failed;
            var control = new BinaryReader(Console.OpenStandardInput());
            string exe = Encoding.Unicode.GetString(Field(control, 65534));
            var command = new StringBuilder(Encoding.Unicode.GetString(Field(control, 65534)));
            string cwd = Encoding.Unicode.GetString(Field(control, 65534));
            byte[] env = Field(control, 1024 * 1024);
            byte[] input = Field(control, 16 * 1024 * 1024);
            // Closing stdin, including on abrupt daemon exit, requests cancellation.
            var monitor = new Thread(() => {
                try { control.ReadByte(); } catch (IOException) {}
                stop = true;
            }) { IsBackground = true };
            monitor.Start();

            job = CreateJobObjectW(H.Zero, H.Zero);
            Require(job != H.Zero, "CreateJob");
            var limits = new Limits { LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE };
            Require(SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref limits, Marshal.SizeOf(limits)), "Limits");
            H read, write;
            Require(CreatePipe(out read, out write, H.Zero, 0), "Pipe");
            var info = new StartupInfoEx {
                cb = Marshal.SizeOf(typeof(StartupInfoEx)), Flags = STARTF_USESTDHANDLES,
                StdIn = read, StdOut = GetStdHandle(-11), StdErr = GetStdHandle(-12)
            };
            foreach (H handle in new H[]{read, info.StdOut, info.StdErr})
                Require(SetHandleInformation(handle, 1, 1), "SetHandle");
            H bytes = H.Zero;
            InitializeProcThreadAttributeList(H.Zero, 2, 0, ref bytes);
            info.Attributes = Marshal.AllocHGlobal(bytes);
            Require(InitializeProcThreadAttributeList(info.Attributes, 2, 0, ref bytes), "InitAttributes");
            Attribute(info.Attributes, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, read, info.StdOut, info.StdErr);
            Attribute(info.Attributes, PROC_THREAD_ATTRIBUTE_JOB_LIST, job);
            ProcessInfo pi;
            if (stop) return Stopped;
            // Atomic on Windows 10+. No spawn-and-assign race or unmanaged fallback.
            Require(CreateProcessW(exe, command, H.Zero, H.Zero, true,
                CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT,
                env, cwd, ref info, out pi), "CreateProcess");
            started = true;
            CloseHandle(pi.Thread);
            CloseHandle(read);
            var writer = new Thread(() => {
                try {
                    using (var pipe = new FileStream(new SafeFileHandle(write, true), FileAccess.Write))
                        pipe.Write(input, 0, input.Length);
                    inputOk = true;
                } catch (IOException) {}
            }) { IsBackground = true };
            writer.Start();
            uint code = 0;
            while (!stop) {
                uint wait = WaitForSingleObject(pi.Process, 30);
                if (wait == 258) continue; // WAIT_TIMEOUT
                if (wait != 0 || !GetExitCodeProcess(pi.Process, out code)) return Unknown;
                break;
            }
            // A completed target may still have descendants. Return a final
            // result only when the entire job is known to be empty.
            if (!TerminateJobObject(job, 1)) return Unknown;
            for (int i = 0; i < 500; i++) {
                Accounting stats;
                if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation, out stats,
                    Marshal.SizeOf(typeof(Accounting)), H.Zero)) return Unknown;
                if (stats.Active != 0) { Thread.Sleep(10); continue; }
                if (stop) return Stopped;
                if ((!writer.Join(1000) || !inputOk) && code == 0) return Incomplete;
                // Append status only after all child stdout handles are closed.
                using (var result = new BinaryWriter(Console.OpenStandardOutput())) {
                    result.Write(0x574a4341); // ACJW
                    result.Write(code);
                }
                return 0;
            }
            return Unknown;
        } catch (Exception error) {
            if (!started && error is IOException) Console.Error.WriteLine(error.Message);
            return started ? Unknown : Failed;
        } finally {
            if (job != H.Zero) CloseHandle(job);
        }
    }
}

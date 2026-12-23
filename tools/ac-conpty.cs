// A one-session x64 ConPTY host. The daemon's pipe handles and the job handle
// are never inherited by the target. Only the console carries terminal data.
// Child creation and job enrollment are atomic, including on daemon failure.
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;
using H = System.IntPtr;

internal static class CanvasConPty {
    const int JobList = 0x2000D, PseudoConsole = 0x20016, JobLimits = 9, JobAccounting = 1;
    const uint KillOnClose = 0x2000, ExtendedStartup = 0x80000, UnicodeEnvironment = 0x400;
    const int Failed = 41, Lost = 42, Stopped = 43;
    [StructLayout(LayoutKind.Explicit, Size = 144)]
    struct Limits { [FieldOffset(16)] public uint Flags; }
    [StructLayout(LayoutKind.Sequential)]
    struct Accounting {
        public long User, Kernel, PeriodUser, PeriodKernel;
        public uint Faults, Total, Active, Terminated;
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
    [StructLayout(LayoutKind.Sequential)]
    struct Coord { public short X, Y; }
    [DllImport("kernel32.dll")] static extern H CreateJobObjectW(H security, H name);
    [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(H job, int type, ref Limits value, int size);
    [DllImport("kernel32.dll")] static extern bool QueryInformationJobObject(H job, int type, out Accounting value, int size, H returned);
    [DllImport("kernel32.dll")] static extern bool TerminateJobObject(H job, uint code);
    [DllImport("kernel32.dll")] static extern bool InitializeProcThreadAttributeList(H list, int count, uint flags, ref H bytes);
    [DllImport("kernel32.dll")] static extern bool UpdateProcThreadAttribute(H list, uint flags, H key, H value, H bytes, H previous, H returned);
    [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(H list);
    [DllImport("kernel32.dll")] static extern bool CreatePipe(out H read, out H write, H security, int size);
    [DllImport("kernel32.dll")] static extern int CreatePseudoConsole(Coord size, H input, H output, uint flags, out H console);
    [DllImport("kernel32.dll")] static extern int ResizePseudoConsole(H console, Coord size);
    [DllImport("kernel32.dll")] static extern void ClosePseudoConsole(H console);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(H handle);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(H handle, uint ms);
    [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(H handle, out uint code);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern bool CreateProcessW(string exe, StringBuilder command, H p, H t, bool inherit,
        uint flags, byte[] env, string cwd, ref StartupInfoEx info, out ProcessInfo process);

    static void Require(bool ok) { if (!ok) throw new IOException(); }
    static byte[] Field(BinaryReader reader, int limit) {
        int count = reader.ReadInt32();
        Require(count > 0 && count <= limit);
        byte[] field = reader.ReadBytes(count);
        Require(field.Length == count);
        return field;
    }
    static Coord Size(BinaryReader reader) {
        var size = new Coord { X = reader.ReadInt16(), Y = reader.ReadInt16() };
        Require(size.X > 0 && size.X <= 500 && size.Y > 0 && size.Y <= 300);
        return size;
    }
    static ProcessInfo Start(string exe, string argv, string cwd, byte[] env, H job, H console) {
        // Without STARTF_USESTDHANDLES and explicit null handles, Windows
        // duplicates the parent's pipes despite bInheritHandles=false.
        var si = new StartupInfoEx { cb = Marshal.SizeOf(typeof(StartupInfoEx)), Flags = 0x100 };
        H bytes = H.Zero;
        InitializeProcThreadAttributeList(H.Zero, 2, 0, ref bytes);
        Require(bytes != H.Zero);
        si.Attributes = Marshal.AllocHGlobal(bytes);
        H jobs = Marshal.AllocHGlobal(H.Size);
        bool init = false;
        try {
            Marshal.WriteIntPtr(jobs, job);
            init = InitializeProcThreadAttributeList(si.Attributes, 2, 0, ref bytes);
            Require(init);
            Require(UpdateProcThreadAttribute(si.Attributes, 0, (H)JobList, jobs, (H)H.Size, H.Zero, H.Zero));
            // HPCON is already an opaque pointer. Unlike the job list it is passed by value.
            Require(UpdateProcThreadAttribute(si.Attributes, 0, (H)PseudoConsole, console, (H)H.Size, H.Zero, H.Zero));
            ProcessInfo pi;
            Require(CreateProcessW(exe, new StringBuilder(argv), H.Zero, H.Zero, false,
                ExtendedStartup | UnicodeEnvironment, env, cwd, ref si, out pi));
            return pi;
        } finally {
            if (init) DeleteProcThreadAttributeList(si.Attributes);
            Marshal.FreeHGlobal(jobs);
            Marshal.FreeHGlobal(si.Attributes);
        }
    }

    static volatile bool stopping, failed, closing;
    sealed class Packet { public byte[] Data; public Coord Size; }
    static readonly object gate = new object(), resizing = new object();
    static readonly Queue<Packet> packets = new Queue<Packet>();
    static int pending;
    // Keep control/EOF detection separate from a potentially blocked console write.
    static void ReadCommands(BinaryReader reader) {
        try {
            while (!closing) {
                int op = reader.ReadByte();
                if (op == 3) break;
                var packet = new Packet();
                if (op == 1) packet.Data = Field(reader, 65536);
                else if (op == 2) packet.Size = Size(reader);
                else throw new InvalidDataException();
                lock (gate) {
                    pending += packet.Data == null ? 4 : packet.Data.Length;
                    Require(packets.Count < 4096 && pending <= 1024 * 1024);
                    packets.Enqueue(packet);
                    Monitor.Pulse(gate);
                }
            }
        } catch (EndOfStreamException) {
            // The daemon exited.
        } catch (Exception) { failed = true; }
        finally { stopping = true; }
    }
    static void WriteConsole(H pipe, H console) {
        try {
            using (var input = new FileStream(new SafeFileHandle(pipe, true), FileAccess.Write, 4096)) {
                while (!closing) {
                    Packet packet;
                    lock (gate) {
                        while (packets.Count == 0 && !closing) Monitor.Wait(gate);
                        if (closing) return;
                        packet = packets.Dequeue();
                        pending -= packet.Data == null ? 4 : packet.Data.Length;
                    }
                    if (packet.Data != null) {
                        input.Write(packet.Data, 0, packet.Data.Length);
                        input.Flush();
                    } else lock (resizing) {
                        if (!closing) Require(ResizePseudoConsole(console, packet.Size) == 0);
                    }
                }
            }
        } catch (Exception) { if (!closing) failed = true; }
    }
    static void Drain(H pipe) {
        try {
            using (var output = new FileStream(new SafeFileHandle(pipe, true), FileAccess.Read, 16384)) {
                var terminal = Console.OpenStandardOutput();
                var buf = new byte[16384];
                int n;
                while ((n = output.Read(buf, 0, buf.Length)) > 0) {
                    terminal.Write(buf, 0, n);
                    terminal.Flush();
                }
            }
        } catch (Exception) { failed = true; }
    }
    static Thread Background(ThreadStart action) {
        var thread = new Thread(action) { IsBackground = true };
        thread.Start();
        return thread;
    }
    static void StopJob(H job) {
        Require(TerminateJobObject(job, 1));
        Accounting stats;
        for (int i = 0; i < 300; i++) {
            Require(QueryInformationJobObject(job, JobAccounting, out stats, Marshal.SizeOf(typeof(Accounting)), H.Zero));
            if (stats.Active == 0) return;
            Thread.Sleep(10);
        }
        throw new IOException();
    }
    static int Main() {
        H job = H.Zero, console = H.Zero, process = H.Zero, inputRead = H.Zero, outputWrite = H.Zero;
        try {
            if (H.Size != 8) return Failed;
            var reader = new BinaryReader(Console.OpenStandardInput());
            string exe = Encoding.Unicode.GetString(Field(reader, 65534));
            string argv = Encoding.Unicode.GetString(Field(reader, 65534));
            string cwd = Encoding.Unicode.GetString(Field(reader, 65534));
            byte[] env = Field(reader, 1024 * 1024);
            Coord size = Size(reader);
            Background(() => ReadCommands(reader));
            job = CreateJobObjectW(H.Zero, H.Zero);
            var limits = new Limits { Flags = KillOnClose };
            Require(job != H.Zero && SetInformationJobObject(job, JobLimits, ref limits, Marshal.SizeOf(limits)));
            H inputWrite, outputRead;
            Require(CreatePipe(out inputRead, out inputWrite, H.Zero, 65536));
            Require(CreatePipe(out outputRead, out outputWrite, H.Zero, 65536));
            var output = Background(() => Drain(outputRead));
            Require(CreatePseudoConsole(size, inputRead, outputWrite, 0, out console) == 0);
            if (stopping) return Stopped;
            ProcessInfo pi = Start(exe, argv, cwd, env, job, console);
            process = pi.Process;
            CloseHandle(pi.Thread);
            CloseHandle(inputRead); inputRead = H.Zero;
            CloseHandle(outputWrite); outputWrite = H.Zero;
            // The child cannot forge these status messages by printing VT bytes.
            var status = new BinaryWriter(Console.OpenStandardError());
            status.Write(0x31504341); // ACP1
            status.Write(pi.Pid);
            status.Flush();
            Background(() => WriteConsole(inputWrite, console));
            uint code = 0;
            while (!stopping && !failed) {
                uint wait = WaitForSingleObject(process, 25);
                if (wait == 258) continue;
                Require(wait == 0 && GetExitCodeProcess(process, out code));
                break;
            }
            bool cancelled = stopping;
            closing = true;
            lock (gate) Monitor.Pulse(gate);
            StopJob(job);
            // Drain the final console output concurrently, even on older Windows
            // versions where ClosePseudoConsole waits for the reader.
            lock (resizing) { ClosePseudoConsole(console); console = H.Zero; }
            if (!output.Join(4000) || failed) return Lost;
            if (cancelled) return Stopped;
            status.Write(code);
            status.Flush();
            return 0;
        } catch (Exception) {
            return process == H.Zero ? Failed : Lost;
        } finally {
            closing = true;
            if (job != H.Zero) CloseHandle(job);
            if (process != H.Zero) CloseHandle(process);
            if (inputRead != H.Zero) CloseHandle(inputRead);
            if (outputWrite != H.Zero) CloseHandle(outputWrite);
            if (console != H.Zero) lock (resizing) ClosePseudoConsole(console);
        }
    }
}

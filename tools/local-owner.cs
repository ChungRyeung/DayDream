// Identify the server end of an established loopback connection before
// sending any HTTP data. A listening port alone could belong to a relay.
using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Security.Cryptography.X509Certificates;
using System.Text;

static class LocalOwner {
    [DllImport("iphlpapi.dll")]
    static extern int GetExtendedTcpTable(IntPtr table, ref int size, bool sort, int family, int kind, int reserved);

    [StructLayout(LayoutKind.Sequential)]
    struct TcpRow {
        public int state, localAddress, localPort, remoteAddress, remotePort, pid;
    }

    static int ServerPid(int serverPort, int clientPort) {
        int bytes = 0;
        const int ipv4 = 2, ownerPidAll = 5, insufficientBuffer = 122;
        for (int tries = 0; tries < 4; ++tries) {
            IntPtr table = bytes == 0 ? IntPtr.Zero : Marshal.AllocHGlobal(bytes);
            try {
                int result = GetExtendedTcpTable(table, ref bytes, false, ipv4, ownerPidAll, 0);
                if (result == insufficientBuffer) continue;
                if (result != 0 || table == IntPtr.Zero) break;
                int count = Marshal.ReadInt32(table), size = Marshal.SizeOf(typeof(TcpRow));
                int loopback = BitConverter.ToInt32(IPAddress.Loopback.GetAddressBytes(), 0);
                for (int i = 0; i < count; ++i) {
                    var row = (TcpRow)Marshal.PtrToStructure(table + 4 + i * size, typeof(TcpRow));
                    if (row.state == 5 && row.localAddress == loopback && row.remoteAddress == loopback &&
                        (ushort)IPAddress.NetworkToHostOrder((short)row.localPort) == serverPort &&
                        (ushort)IPAddress.NetworkToHostOrder((short)row.remotePort) == clientPort)
                        return row.pid;
                }
                break;
            } finally { Marshal.FreeHGlobal(table); }
        }
        throw new InvalidOperationException();
    }

    [StructLayout(LayoutKind.Sequential)]
    struct TrustData {
        public int size;
        public IntPtr policy, client;
        public int ui, revocation, choice;
        public IntPtr file;
        public int action;
        public IntPtr state, url;
        public int flags, context;
        public IntPtr settings;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct TrustFile {
        public int size;
        public IntPtr path, handle, subject;
    }

    [DllImport("wintrust.dll", ExactSpelling = true)]
    static extern int WinVerifyTrust(IntPtr window, ref Guid action, ref TrustData data);

    static string Publisher(string path) {
        var action = new Guid("00AAC56B-CD44-11D0-8CC2-00C04FC295EE");
        var file = new TrustFile { size = Marshal.SizeOf(typeof(TrustFile)), path = Marshal.StringToCoTaskMemUni(path) };
        IntPtr ptr = Marshal.AllocHGlobal(file.size);
        try {
            Marshal.StructureToPtr(file, ptr, false);
            // WTD_CACHE_ONLY_URL_RETRIEVAL | WTD_REVOCATION_CHECK_NONE
            var data = new TrustData { size = Marshal.SizeOf(typeof(TrustData)), ui = 2, choice = 1, file = ptr, flags = 0x1010 };
            if (WinVerifyTrust(new IntPtr(-1), ref action, ref data) != 0) return "";
            var cert = new X509Certificate2(X509Certificate.CreateFromSignedFile(path));
            return cert.GetNameInfo(X509NameType.SimpleName, false).ToLowerInvariant().Replace(",", "").TrimEnd('.');
        } finally {
            Marshal.FreeCoTaskMem(file.path);
            Marshal.FreeHGlobal(ptr);
        }
    }

    static int Main(string[] args) {
        try {
            int port = int.Parse(args[0]), peer = int.Parse(args[1]);
            using (var process = Process.GetProcessById(ServerPid(port, peer))) {
                string path = process.MainModule.FileName;
                if (!Path.IsPathRooted(path) || path.StartsWith(@"\\") ||
                    new DriveInfo(Path.GetPathRoot(path)).DriveType != DriveType.Fixed) return 1;
                string exe = Path.GetFileName(path).ToLowerInvariant();
                if (port == 11434 && exe == "ollama.exe") {
                    if (Publisher(path) != "ollama inc") return 1;
                } else if (port == 1234 && (exe == "lm studio.exe" || exe == "llmster.exe")) {
                    if (Publisher(path) != "element labs inc") return 1;
                } else return 1;
                if (process.HasExited) return 1;
                Console.OutputEncoding = new UTF8Encoding(false);
                Console.WriteLine(path);
                Console.WriteLine(process.MainModule.FileVersionInfo.FileVersion);
                Console.WriteLine(process.Id);
                Console.WriteLine(process.StartTime.ToUniversalTime().Ticks);
                return 0;
            }
        } catch { return 1; }
    }
}

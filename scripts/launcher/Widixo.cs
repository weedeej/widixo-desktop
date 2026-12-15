using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

// This executable stays outside the version directories. It never modifies a running build.
internal static class Widixo {
    static readonly string Home = Path.GetDirectoryName(typeof(Widixo).Assembly.Location);
    static readonly string Versions = Path.Combine(Home, "versions");
    static readonly string Active = Path.Combine(Home, "active.txt");
    const string ManifestName = ".cutline-release.json";
    const string HostName = "Cutline.exe"; // legacy-identity

    sealed class Envelope {
        public string payload { get; set; }
        public string signature { get; set; }
    }
    sealed class ReleaseFile {
        public string path { get; set; }
        public long size { get; set; }
        public string sha256 { get; set; }
    }
    sealed class Manifest {
        public int schema { get; set; }
        public string version { get; set; }
        public ReleaseFile[] files { get; set; }
    }

    static void Check(bool valid) {
        if (!valid) throw new InvalidDataException("The release is incomplete or invalid.");
    }

    static Version Parse(string value) {
        Version version;
        if (!Version.TryParse(value, out version) || version.Build < 0 || version.Revision != -1 ||
            version.ToString() != value) throw new InvalidDataException("Invalid version.");
        return version;
    }

    static void RejectLink(string path) {
        Check((File.GetAttributes(path) & FileAttributes.ReparsePoint) == 0);
    }

    static string Host(string version) {
        Check(Parse(version) >= Parse(Release.Initial));
        string folder = Path.Combine(Versions, version);
        string exe = Path.Combine(folder, HostName);
        RejectLink(Versions);
        RejectLink(folder);
        RejectLink(exe);
        return exe;
    }

    static string ReadActive(out string notice) {
        notice = null;
        if (File.Exists(Active)) {
            try {
                RejectLink(Active);
                Check(new FileInfo(Active).Length <= 64);
                string saved = File.ReadAllText(Active).Trim();
                Host(saved);
                return saved;
            } catch (Exception) {
                notice = "The selected version is unavailable. Widixo reopened the original installation.";
            }
        }
        return Release.Initial;
    }

    static string Hex(byte[] bytes) {
        return BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant();
    }

    static void Verify(string version) {
        string folder = Path.GetDirectoryName(Host(version));
        string path = Path.Combine(folder, ManifestName);
        RejectLink(path);
        Check(new FileInfo(path).Length <= 8 * 1024 * 1024);
        var json = new JavaScriptSerializer { MaxJsonLength = 8 * 1024 * 1024, RecursionLimit = 12 };
        var signed = json.Deserialize<Envelope>(File.ReadAllText(path));
        var payload = Convert.FromBase64String(signed.payload);
        using (var rsa = RSA.Create()) {
            rsa.ImportParameters(new RSAParameters {
                Modulus = Convert.FromBase64String(Release.Modulus),
                Exponent = Convert.FromBase64String(Release.Exponent)
            });
            Check(rsa.VerifyData(payload, Convert.FromBase64String(signed.signature),
                HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1));
        }
        var release = json.Deserialize<Manifest>(Encoding.UTF8.GetString(payload));
        Check(release.schema == 1 && release.version == version);
        var files = new Dictionary<string, ReleaseFile>(StringComparer.Ordinal);
        var folders = new HashSet<string>(StringComparer.Ordinal);
        foreach (var entry in release.files) {
            files.Add(entry.path, entry);
            for (int i = 0; i < entry.path.Length; ++i)
                if (entry.path[i] == '/') folders.Add(entry.path.Substring(0, i));
        }
        Check(files.ContainsKey(HostName));

        // Open only enumerated local files. No path from a manifest is passed to the file system.
        var remaining = new Stack<string>();
        remaining.Push(folder);
        using (var sha = new SHA256CryptoServiceProvider()) {
            while (remaining.Count != 0) {
                foreach (var item in Directory.EnumerateFileSystemEntries(remaining.Pop())) {
                    RejectLink(item);
                    var name = item.Substring(folder.Length + 1).Replace('\\', '/');
                    if (Directory.Exists(item)) {
                        Check(folders.Remove(name));
                        remaining.Push(item);
                    } else if (name != ManifestName) {
                        ReleaseFile entry;
                        Check(files.TryGetValue(name, out entry));
                        using (var stream = File.OpenRead(item)) {
                            Check(stream.Length == entry.size && Hex(sha.ComputeHash(stream)) == entry.sha256);
                        }
                        files.Remove(name);
                    }
                }
            }
        }
        Check(files.Count == 0 && folders.Count == 0);
    }

    static Process Start(string version, string bootFile, string notice) {
        var exe = Host(version);
        var run = new ProcessStartInfo(exe) {
            UseShellExecute = false, WorkingDirectory = Path.GetDirectoryName(exe)
        };
        // Electron-based development tools can export this to their shells.
        // The desktop must start as an editor on both launch and rollback.
        run.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE");
        run.EnvironmentVariables.Remove("NODE_OPTIONS");
        run.EnvironmentVariables["CUTLINE_INSTALL_DIR"] = Home;
        run.EnvironmentVariables["CUTLINE_ACTIVE_VERSION"] = version;
        run.EnvironmentVariables.Remove("CUTLINE_BOOT_FILE");
        run.EnvironmentVariables.Remove("CUTLINE_ROLLBACK");
        if (bootFile != null) run.EnvironmentVariables["CUTLINE_BOOT_FILE"] = bootFile;
        if (notice != null) run.EnvironmentVariables["CUTLINE_ROLLBACK"] = notice;
        return Process.Start(run);
    }

    static bool Closed(int pid) {
        try {
            using (var host = Process.GetProcessById(pid)) return host.WaitForExit(60000);
        } catch (ArgumentException) {
            return true; // Already gone before the launcher started.
        }
    }

    static bool Ready(string file) {
        try {
            return File.Exists(file) && new FileInfo(file).Length == 5 && File.ReadAllText(file) == "ready";
        } catch (IOException) {
            return false; // The renderer may still be writing its acknowledgement.
        }
    }

    static void Commit(string version) {
        string temp = Active + "." + Guid.NewGuid().ToString("N");
        try {
            using (var file = new FileStream(temp, FileMode.CreateNew, FileAccess.Write)) {
                var bytes = Encoding.ASCII.GetBytes(version);
                file.Write(bytes, 0, bytes.Length);
                file.Flush(true);
            }
            if (File.Exists(Active)) File.Replace(temp, Active, null);
            else File.Move(temp, Active);
        } finally {
            if (File.Exists(temp)) File.Delete(temp);
        }
    }

    static void TryBoot(string version) {
        string boot = Path.Combine(Home, ".boot-" + Guid.NewGuid().ToString("N"));
        using (var child = Start(version, boot, null)) {
            try {
                var timer = Stopwatch.StartNew();
                while (timer.Elapsed.TotalSeconds < 60 && !child.WaitForExit(200)) {
                    if (Ready(boot) && !child.HasExited) {
                        Commit(version);
                        return;
                    }
                }
                throw new IOException("The updated editor could not start.");
            } catch {
                if (!child.HasExited) {
                    child.Kill();
                    child.WaitForExit(10000);
                }
                throw;
            } finally {
                try { File.Delete(boot); } catch (IOException) {}
            }
        }
    }

    static int Launch(string[] args) {
        string notice;
        string current = ReadActive(out notice);
        if (args.Length != 0) {
            int pid;
            if (args.Length != 3 || args[0] != "--update" ||
                !int.TryParse(args[1], NumberStyles.None, CultureInfo.InvariantCulture, out pid) ||
                pid <= 0 || !Closed(pid)) return 1;
            try {
                Check(Parse(args[2]) > Parse(current));
                Verify(args[2]);
                TryBoot(args[2]);
                return 0;
            } catch (Exception) {
                notice = "The update failed verification or did not start. Widixo reopened " + current + ".";
            }
        }
        using (Start(current, null, notice)) {}
        return notice == null ? 0 : 2;
    }

    [STAThread]
    static int Main(string[] args) {
        try {
            // Prevent another click on the shortcut from opening the previous editor mid-upgrade.
            string id;
            using (var sha = SHA256.Create())
                id = Hex(sha.ComputeHash(Encoding.UTF8.GetBytes(Home.ToUpperInvariant())));
            using (var mutex = new Mutex(false, @"Local\Widixo-" + id)) {
                try { if (!mutex.WaitOne(0)) return 0; } catch (AbandonedMutexException) {}
                try { return Launch(args); } finally { mutex.ReleaseMutex(); }
            }
        } catch (Exception error) {
            string message = error is UnauthorizedAccessException
                ? "Widixo cannot access its installation. Move the complete folder to a writable location."
                : error is FileNotFoundException || error is DirectoryNotFoundException
                ? "The Widixo editor is missing. Keep the launcher and the versions folder together."
                : "Could not open the Widixo editor. Check the installation and try again.";
            MessageBox.Show(message, "Widixo", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }
}

using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("Notflix Server")]
[assembly: AssemblyDescription("Motor local de streaming (P2P, HTTP y FFmpeg) para Notflix Web")]
[assembly: AssemblyProduct("Notflix Server")]
[assembly: AssemblyCompany("Notflix")]
[assembly: AssemblyVersion("1.2.6.0")]
[assembly: AssemblyFileVersion("1.2.6.0")]

namespace NotflixServer
{
    static class Program
    {
        private const string AppId = "NotflixServer";
        private const string LegacyAppId = "NotflixService";
        private const string DisplayName = "Notflix Server";
        private const string DefaultWebUrl = "https://daoez-stream.vercel.app";
        private const int DefaultPort = 3100;
        private const string RunRegKey = @"Software\Microsoft\Windows\CurrentVersion\Run";

        [DllImport("user32.dll")]
        private static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

        private static void EnableHighDpi()
        {
            try
            {
                // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
                if (!SetProcessDpiAwarenessContext(new IntPtr(-4)))
                {
                    SetProcessDPIAware();
                }
            }
            catch
            {
                try { SetProcessDPIAware(); } catch { }
            }
        }

        private static void ApplyDarkTitleBar(IntPtr hwnd)
        {
            try
            {
                int useDark = 1;
                // Windows 10 20H1+ / Windows 11 = attr 20; older Win10 1903/1909 = attr 19
                if (DwmSetWindowAttribute(hwnd, 20, ref useDark, sizeof(int)) != 0)
                {
                    DwmSetWindowAttribute(hwnd, 19, ref useDark, sizeof(int));
                }
            }
            catch { }
        }

        private class ServerConfig
        {
            public int Port = DefaultPort;
            public string WebUrl = DefaultWebUrl;
            public string AllowedOrigins = "";
        }

        private static ServerConfig LoadConfig(string baseDir, string dataDir)
        {
            var cfg = new ServerConfig();
            string[] candidates = new[]
            {
                Path.Combine(baseDir, "server-config.json"),
                Path.Combine(dataDir, "server-config.json")
            };
            foreach (string path in candidates)
            {
                try
                {
                    if (!File.Exists(path)) continue;
                    string raw = File.ReadAllText(path);
                    Match mPort = Regex.Match(raw, "\"port\"\\s*:\\s*(\\d{4,5})");
                    if (mPort.Success)
                    {
                        int p;
                        if (int.TryParse(mPort.Groups[1].Value, out p) && p >= 1024 && p <= 65535)
                        {
                            cfg.Port = p;
                        }
                    }
                    Match mUrl = Regex.Match(raw, "\"webUrl\"\\s*:\\s*\"(https://[^\"]{4,200})\"");
                    if (mUrl.Success)
                    {
                        cfg.WebUrl = mUrl.Groups[1].Value;
                    }
                    Match mOrigins = Regex.Match(raw, "\"allowedOrigins\"\\s*:\\s*\"([^\"]{0,600})\"");
                    if (mOrigins.Success)
                    {
                        cfg.AllowedOrigins = mOrigins.Groups[1].Value;
                    }
                }
                catch { }
            }
            return cfg;
        }

        [STAThread]
        static void Main()
        {
            EnableHighDpi();
            string baseDir = AppDomain.CurrentDomain.BaseDirectory;
            string dataDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                AppId
            );
            ServerConfig cfg = LoadConfig(baseDir, dataDir);
            string mutexName = @"Local\NotflixServer_Engine_" + cfg.Port;
            string showEventName = @"Local\NotflixServer_Show_" + cfg.Port;

            try
            {
                ServerTrayContext tray;
                bool createdNew;
                using (var mutex = new Mutex(true, mutexName, out createdNew))
                {
                    FollowStartupPath(!createdNew);
                    if (!createdNew)
                    {
                        try
                        {
                            using (var signal = EventWaitHandle.OpenExisting(showEventName))
                            {
                                signal.Set();
                            }
                        }
                        catch
                        {
                            MessageBox.Show(
                                "Notflix Server ya está ejecutándose en la bandeja del sistema (junto al reloj).",
                                DisplayName,
                                MessageBoxButtons.OK,
                                MessageBoxIcon.Information
                            );
                        }
                        return;
                    }

                    Application.EnableVisualStyles();
                    Application.SetCompatibleTextRenderingDefault(false);
                    tray = new ServerTrayContext(baseDir, dataDir, cfg, showEventName);
                    Application.Run(tray);
                }
                // Out of the mutex: the new version needs it
                tray.InstallPendingUpdate();
            }
            catch (Exception ex)
            {
                try
                {
                    Directory.CreateDirectory(dataDir);
                    File.AppendAllText(
                        Path.Combine(dataDir, "server.log"),
                        "[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] FATAL: " + ex + Environment.NewLine
                    );
                }
                catch { }
                MessageBox.Show(
                    "No se pudo iniciar Notflix Server:\n\n" + ex.Message,
                    DisplayName,
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
            }
        }

        private static string StartupCommand()
        {
            return "\"" + Application.ExecutablePath + "\" --background";
        }

        private static Version FileVersion(string path)
        {
            FileVersionInfo v = FileVersionInfo.GetVersionInfo(path);
            return new Version(v.FileMajorPart, v.FileMinorPart, v.FileBuildPart);
        }

        /// <summary>
        /// If "Start with Windows" is on, it follows the EXE the user opens, which may be a newer download in
        /// another folder. While another copy is running, only a newer one takes over the next start.
        /// </summary>
        private static void FollowStartupPath(bool alreadyRunning)
        {
            try
            {
                using (var key = Registry.CurrentUser.OpenSubKey(RunRegKey, true))
                {
                    string saved = key == null ? null : key.GetValue(AppId) as string;
                    if (saved == null) return;
                    string savedExe = saved.Split('"')[saved.StartsWith("\"") ? 1 : 0];
                    if (alreadyRunning && File.Exists(savedExe) &&
                        FileVersion(savedExe) >= FileVersion(Application.ExecutablePath)) return;
                    key.SetValue(AppId, StartupCommand());
                }
            }
            catch { }
        }

        /// <summary>
        /// Win32 Job Object with KILL_ON_JOB_CLOSE so child node.exe / ffmpeg.exe processes
        /// are ALWAYS terminated by the OS kernel if Notflix Server.exe terminates unexpectedly.
        /// </summary>
        private sealed class ChildProcessJob : IDisposable
        {
            private IntPtr _handle;

            [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
            private static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

            [DllImport("kernel32.dll")]
            private static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpInfo, uint cbInfo);

            [DllImport("kernel32.dll", SetLastError = true)]
            private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

            [DllImport("kernel32.dll", SetLastError = true)]
            private static extern bool CloseHandle(IntPtr hObject);

            [StructLayout(LayoutKind.Sequential)]
            private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
            {
                public long PerProcessUserTimeLimit;
                public long PerJobUserTimeLimit;
                public uint LimitFlags;
                public UIntPtr MinimumWorkingSetSize;
                public UIntPtr MaximumWorkingSetSize;
                public uint ActiveProcessLimit;
                public UIntPtr Affinity;
                public uint PriorityClass;
                public uint SchedulingClass;
            }

            [StructLayout(LayoutKind.Sequential)]
            private struct IO_COUNTERS
            {
                public ulong ReadOperationCount;
                public ulong WriteOperationCount;
                public ulong OtherOperationCount;
                public ulong ReadTransferCount;
                public ulong WriteTransferCount;
                public ulong OtherTransferCount;
            }

            [StructLayout(LayoutKind.Sequential)]
            private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
            {
                public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
                public IO_COUNTERS IoInfo;
                public UIntPtr ProcessMemoryLimit;
                public UIntPtr JobMemoryLimit;
                public UIntPtr PeakProcessMemoryUsed;
                public UIntPtr PeakJobMemoryUsed;
            }

            public ChildProcessJob()
            {
                try
                {
                    _handle = CreateJobObject(IntPtr.Zero, null);
                    if (_handle == IntPtr.Zero) return;

                    var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                    // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000
                    info.BasicLimitInformation.LimitFlags = 0x2000;

                    int len = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
                    IntPtr ptr = Marshal.AllocHGlobal(len);
                    try
                    {
                        Marshal.StructureToPtr(info, ptr, false);
                        // JobObjectExtendedLimitInformation = 9
                        SetInformationJobObject(_handle, 9, ptr, (uint)len);
                    }
                    finally
                    {
                        Marshal.FreeHGlobal(ptr);
                    }
                }
                catch
                {
                    _handle = IntPtr.Zero;
                }
            }

            public void Assign(Process proc)
            {
                if (_handle == IntPtr.Zero || proc == null) return;
                try { AssignProcessToJobObject(_handle, proc.Handle); } catch { }
            }

            public void Dispose()
            {
                if (_handle != IntPtr.Zero)
                {
                    try { CloseHandle(_handle); } catch { }
                    _handle = IntPtr.Zero;
                }
            }
        }

        private sealed class DarkColorTable : ProfessionalColorTable
        {
            public override Color MenuBorder { get { return Color.FromArgb(44, 44, 54); } }
            public override Color ToolStripDropDownBackground { get { return Color.FromArgb(20, 20, 26); } }
            public override Color ImageMarginGradientBegin { get { return Color.FromArgb(20, 20, 26); } }
            public override Color ImageMarginGradientMiddle { get { return Color.FromArgb(20, 20, 26); } }
            public override Color ImageMarginGradientEnd { get { return Color.FromArgb(20, 20, 26); } }
            public override Color MenuItemSelected { get { return Color.FromArgb(40, 40, 52); } }
            public override Color MenuItemBorder { get { return Color.FromArgb(56, 56, 70); } }
            public override Color SeparatorDark { get { return Color.FromArgb(42, 42, 52); } }
            public override Color SeparatorLight { get { return Color.FromArgb(42, 42, 52); } }
            public override Color CheckBackground { get { return Color.FromArgb(229, 9, 20); } }
            public override Color CheckSelectedBackground { get { return Color.FromArgb(246, 18, 29); } }
        }

        private sealed class DarkMenuRenderer : ToolStripProfessionalRenderer
        {
            public DarkMenuRenderer() : base(new DarkColorTable()) { RoundedEdges = false; }

            protected override void OnRenderItemText(ToolStripItemTextRenderEventArgs e)
            {
                if (!e.Item.Enabled)
                {
                    e.TextColor = Color.FromArgb(165, 165, 180);
                }
                else
                {
                    e.TextColor = Color.FromArgb(244, 244, 248);
                }
                base.OnRenderItemText(e);
            }
        }

        /// <summary>
        /// Seekable read-only view over a slice of an underlying Stream so ZipArchive can
        /// stream an appended single-file runtime archive directly from Application.ExecutablePath.
        /// </summary>
        private sealed class SubStream : Stream
        {
            private readonly Stream _baseStream;
            private readonly long _offset;
            private readonly long _length;
            private long _position;

            public SubStream(Stream baseStream, long offset, long length)
            {
                _baseStream = baseStream;
                _offset = offset;
                _length = length;
                _position = 0;
            }

            public override bool CanRead { get { return true; } }
            public override bool CanSeek { get { return true; } }
            public override bool CanWrite { get { return false; } }
            public override long Length { get { return _length; } }
            public override long Position
            {
                get { return _position; }
                set { Seek(value, SeekOrigin.Begin); }
            }

            public override int Read(byte[] buffer, int offset, int count)
            {
                long remaining = _length - _position;
                if (remaining <= 0) return 0;
                int toRead = (int)Math.Min(count, remaining);
                _baseStream.Seek(_offset + _position, SeekOrigin.Begin);
                int read = _baseStream.Read(buffer, offset, toRead);
                _position += read;
                return read;
            }

            public override long Seek(long offset, SeekOrigin origin)
            {
                long target;
                if (origin == SeekOrigin.Begin) target = offset;
                else if (origin == SeekOrigin.Current) target = _position + offset;
                else target = _length + offset;
                if (target < 0) target = 0;
                if (target > _length) target = _length;
                _position = target;
                return _position;
            }

            public override void Flush() { }
            public override void SetLength(long value) { throw new NotSupportedException(); }
            public override void Write(byte[] buffer, int offset, int count) { throw new NotSupportedException(); }
        }

        private sealed class EmbeddedRuntimeHeader
        {
            public long ZipOffset;
            public long ZipLength;
            public string RuntimeId;
        }

        private static EmbeddedRuntimeHeader TryReadEmbeddedRuntime(string exePath)
        {
            try
            {
                using (var fs = new FileStream(exePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
                {
                    if (fs.Length < 32) return null;
                    fs.Seek(-32, SeekOrigin.End);
                    byte[] footer = new byte[32];
                    int read = fs.Read(footer, 0, 32);
                    if (read != 32) return null;
                    string magic = Encoding.ASCII.GetString(footer, 28, 4);
                    if (magic != "NFX1") return null;
                    long zipOffset = BitConverter.ToInt64(footer, 0);
                    long zipLength = BitConverter.ToInt64(footer, 8);
                    string runtimeId = Encoding.ASCII.GetString(footer, 16, 12).Trim('\0', ' ');
                    if (zipOffset <= 0 || zipLength <= 0 || zipOffset + zipLength + 32 != fs.Length) return null;
                    if (!Regex.IsMatch(runtimeId, "^[a-fA-F0-9]{6,12}$")) runtimeId = "default";
                    return new EmbeddedRuntimeHeader
                    {
                        ZipOffset = zipOffset,
                        ZipLength = zipLength,
                        RuntimeId = runtimeId
                    };
                }
            }
            catch
            {
                return null;
            }
        }

        private sealed class ServerTrayContext : ApplicationContext
        {
            private readonly string _baseDir;
            private readonly string _dataDir;
            private readonly string _logDir;
            private readonly string _logPath;
            private readonly ServerConfig _cfg;
            private readonly bool _isEs = System.Globalization.CultureInfo.CurrentUICulture.TwoLetterISOLanguageName.Equals("es", StringComparison.OrdinalIgnoreCase);
            private string L(string es, string en) { return _isEs ? es : en; }
            private readonly string _localUrl;
            private readonly string _healthUrl;
            private readonly string _shutdownUrl;
            private readonly object _logLock = new object();
            private readonly float _dpiScale;

            private string _runtimeDir;
            private readonly ChildProcessJob _job = new ChildProcessJob();
            private readonly NotifyIcon _trayIcon;
            private readonly ToolStripMenuItem _menuStatusItem;
            private readonly ToolStripMenuItem _menuStartupItem;
            private readonly Form _window;
            private readonly Label _badgeLabel;
            private readonly Label _valAddress;
            private readonly Label _valVideo;
            private readonly Label _valP2p;
            private readonly Label _valSessions;
            private readonly CheckBox _chkStartup;
            private readonly EventWaitHandle _showSignal;
            private readonly System.Windows.Forms.Timer _signalTimer;
            private readonly System.Windows.Forms.Timer _healthTimer;

            private int _checking;
            private bool _extracting;
            private Process _engineProc;
            private bool _stopping;
            private bool _balloonShown;
            private bool _syncingStartupUi;
            private int _restartCount;

            // Same value as UPDATE_EXIT_CODE in server/selfUpdate.js
            private const int UpdateExitCode = 75;
            private readonly string _updateDir;
            private string _updateFile;
            private string _updateVersion;
            private string _updateArgs;

            private int S(int px)
            {
                return (int)Math.Round(px * _dpiScale);
            }

            public ServerTrayContext(string baseDir, string dataDir, ServerConfig cfg, string showEventName)
            {
                _baseDir = baseDir;
                _dataDir = dataDir;
                _updateDir = Path.Combine(dataDir, "update");
                _runtimeDir = baseDir;
                _cfg = cfg;
                _localUrl = "http://127.0.0.1:" + _cfg.Port;
                _healthUrl = _localUrl + "/api/health";
                _shutdownUrl = _localUrl + "/api/shutdown";
                _logPath = ResolveWritableLogPath(dataDir, baseDir, out _logDir);
                TrimLogIfLarge();
                Log("Notflix Server starting from " + _baseDir + " on port " + _cfg.Port);

                using (Graphics g = Graphics.FromHwnd(IntPtr.Zero))
                {
                    _dpiScale = Math.Max(1.0f, Math.Min(2.5f, g.DpiX / 96.0f));
                }

                _showSignal = new EventWaitHandle(false, EventResetMode.AutoReset, showEventName);

                Icon appIcon = null;
                try { appIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
                if (appIcon == null) appIcon = CreateFallbackIcon();

                // Sleek dark right-click tray menu (Stremio Service style, ES/EN localized via OS culture)
                bool startupOn = IsStartupEnabled();
                _menuStatusItem = new ToolStripMenuItem(L("● Iniciando Notflix Server…", "● Starting Notflix Server…")) { Enabled = false };
                _menuStartupItem = new ToolStripMenuItem(L("Iniciar con Windows", "Start with Windows"), null, OnToggleStartup)
                {
                    Checked = startupOn
                };

                var trayMenu = new ContextMenuStrip
                {
                    Renderer = new DarkMenuRenderer(),
                    BackColor = Color.FromArgb(20, 20, 26),
                    ForeColor = Color.FromArgb(244, 244, 248),
                    Font = new Font("Segoe UI", 9.5f),
                    ShowImageMargin = true
                };
                trayMenu.Items.Add(_menuStatusItem);
                trayMenu.Items.Add(new ToolStripSeparator());
                trayMenu.Items.Add(new ToolStripMenuItem(L("Mostrar panel de estado", "Show status panel"), null, delegate { ShowStatusWindow(); }));
                trayMenu.Items.Add(new ToolStripMenuItem(L("Abrir Notflix Web", "Open Notflix Web"), null, delegate { OpenWeb(); }));
                trayMenu.Items.Add(new ToolStripMenuItem(L("Copiar dirección local (", "Copy local address (") + _localUrl + ")", null, delegate { CopyLocalUrl(); }));
                trayMenu.Items.Add(new ToolStripSeparator());
                trayMenu.Items.Add(_menuStartupItem);
                trayMenu.Items.Add(new ToolStripMenuItem(L("Reiniciar motor", "Restart engine"), null, delegate { RestartEngine(); }));
                trayMenu.Items.Add(new ToolStripMenuItem(L("Ver registro (log)", "View log"), null, delegate { OpenLog(); }));
                trayMenu.Items.Add(new ToolStripSeparator());
                trayMenu.Items.Add(new ToolStripMenuItem(L("Salir de Notflix Server", "Quit Notflix Server"), null, delegate { ExitService(); }));

                _trayIcon = new NotifyIcon
                {
                    Icon = appIcon,
                    Text = L("Notflix Server — Iniciando…", "Notflix Server — Starting…"),
                    ContextMenuStrip = trayMenu,
                    Visible = true
                };
                _trayIcon.MouseClick += delegate(object s, MouseEventArgs e)
                {
                    if (e.Button == MouseButtons.Left)
                    {
                        ToggleStatusWindow();
                    }
                };
                _trayIcon.DoubleClick += delegate { ShowStatusWindow(); };

                // Minimalist dark status window (explicit DPI layout, zero AutoScale clipping!)
                _window = new Form
                {
                    Text = DisplayName,
                    Icon = appIcon,
                    StartPosition = FormStartPosition.CenterScreen,
                    ClientSize = new Size(S(460), S(326)),
                    FormBorderStyle = FormBorderStyle.FixedSingle,
                    MaximizeBox = false,
                    MinimizeBox = true,
                    ShowInTaskbar = true,
                    BackColor = Color.FromArgb(11, 11, 14),
                    ForeColor = Color.FromArgb(244, 244, 248),
                    Font = new Font("Segoe UI", 9.5f),
                    AutoScaleMode = AutoScaleMode.None
                };
                _window.HandleCreated += delegate { ApplyDarkTitleBar(_window.Handle); };

                // Header: Notflix red N icon + Title + Live Badge
                var logoBox = new PictureBox
                {
                    Image = appIcon.ToBitmap(),
                    SizeMode = PictureBoxSizeMode.Zoom,
                    Location = new Point(S(20), S(18)),
                    Size = new Size(S(42), S(42))
                };
                _window.Controls.Add(logoBox);

                _window.Controls.Add(new Label
                {
                    Text = "Notflix Server",
                    Location = new Point(S(72), S(16)),
                    AutoSize = true,
                    Font = new Font("Segoe UI", 15f, FontStyle.Bold),
                    ForeColor = Color.White
                });

                _window.Controls.Add(new Label
                {
                    Text = L("Motor local para P2P, HTTP y FFmpeg", "Local engine for P2P, HTTP & FFmpeg"),
                    Location = new Point(S(74), S(46)),
                    AutoSize = true,
                    Font = new Font("Segoe UI", 8.5f),
                    ForeColor = Color.FromArgb(156, 156, 170)
                });

                _badgeLabel = new Label
                {
                    Text = L("● Iniciando…", "● Starting…"),
                    Location = new Point(S(318), S(24)),
                    Size = new Size(S(122), S(26)),
                    TextAlign = ContentAlignment.MiddleCenter,
                    Font = new Font("Segoe UI", 8.5f, FontStyle.Bold),
                    BackColor = Color.FromArgb(52, 42, 16),
                    ForeColor = Color.FromArgb(253, 224, 71)
                };
                _window.Controls.Add(_badgeLabel);

                // Minimalist status card
                var card = new Panel
                {
                    Location = new Point(S(20), S(76)),
                    Size = new Size(S(420), S(126)),
                    BackColor = Color.FromArgb(20, 20, 26),
                    BorderStyle = BorderStyle.FixedSingle
                };
                _window.Controls.Add(card);

                _valAddress = AddMetricRow(card, L("Dirección local", "Local address"), _localUrl, 12);
                _valVideo = AddMetricRow(card, L("Vídeo y GPU", "Video & GPU"), L("Comprobando FFmpeg…", "Checking FFmpeg…"), 40);
                _valP2p = AddMetricRow(card, L("Red P2P (BitTorrent)", "P2P Network (BitTorrent)"), L("Comprobando…", "Checking…"), 68);
                _valSessions = AddMetricRow(card, L("Sesiones activas", "Active sessions"), "HLS: 0  ·  P2P: 0", 96);

                // Startup checkbox
                _chkStartup = new CheckBox
                {
                    Text = L("Iniciar automáticamente con Windows (en segundo plano)", "Start automatically with Windows (background)"),
                    Location = new Point(S(22), S(212)),
                    AutoSize = true,
                    Checked = startupOn,
                    ForeColor = Color.FromArgb(212, 212, 224),
                    Font = new Font("Segoe UI", 9f)
                };
                _chkStartup.CheckedChanged += delegate
                {
                    if (_syncingStartupUi) return;
                    SetStartupEnabled(_chkStartup.Checked);
                };
                _window.Controls.Add(_chkStartup);

                // Minimalist tray hint
                _window.Controls.Add(new Label
                {
                    Text = L("Al minimizar o cerrar, Notflix Server sigue activo en la bandeja del sistema.", "When minimized or closed, Notflix Server stays active in the system tray."),
                    Location = new Point(S(20), S(240)),
                    Size = new Size(S(420), S(22)),
                    Font = new Font("Segoe UI", 8.25f),
                    ForeColor = Color.FromArgb(135, 135, 150)
                });

                // Action buttons (strictly positioned, never clipped)
                AddButton(L("Abrir Notflix Web", "Open Notflix Web"), 20, 168, true, delegate { OpenWeb(); });
                AddButton(L("Reiniciar", "Restart"), 198, 114, false, delegate { RestartEngine(); });
                AddButton(L("Ocultar", "Hide"), 322, 118, false, delegate { HideToTray(false); });

                // Close (X) -> ALWAYS hide cleanly to system tray without ever closing the app or mutating ShowInTaskbar
                _window.FormClosing += delegate(object s, FormClosingEventArgs e)
                {
                    if (!_stopping &&
                        e.CloseReason != CloseReason.WindowsShutDown &&
                        e.CloseReason != CloseReason.TaskManagerClosing &&
                        e.CloseReason != CloseReason.ApplicationExitCall)
                    {
                        e.Cancel = true;
                        HideToTray(true);
                    }
                };

                // Minimize (_) -> restore Normal state and hide cleanly to system tray (zero RecreateHandle!)
                _window.Resize += delegate
                {
                    if (!_stopping && _window.WindowState == FormWindowState.Minimized)
                    {
                        try
                        {
                            _window.BeginInvoke((Action)delegate
                            {
                                if (_stopping) return;
                                _window.WindowState = FormWindowState.Normal;
                                HideToTray(true);
                            });
                        }
                        catch (InvalidOperationException) { }
                    }
                };

                // Force HWND creation once upfront so BeginInvoke ALWAYS works even in --background mode
                IntPtr forceHandle = _window.Handle;
                ApplyDarkTitleBar(forceHandle);

                SystemEvents.SessionEnding += delegate { ExitService(); };

                _signalTimer = new System.Windows.Forms.Timer { Interval = 300 };
                _signalTimer.Tick += delegate
                {
                    if (_showSignal.WaitOne(0)) ShowStatusWindow();
                };
                _signalTimer.Start();

                _healthTimer = new System.Windows.Forms.Timer { Interval = 3500 };
                _healthTimer.Tick += delegate { if (!_extracting) CheckHealthAsync(); };
                _healthTimer.Start();

                bool backgroundMode = Array.IndexOf(Environment.GetCommandLineArgs(), "--background") >= 0;
                if (backgroundMode)
                {
                    _window.Hide();
                }
                else
                {
                    ShowStatusWindow();
                }

                DeletePreviousExe();
                PrepareRuntimeAndStart();
            }

            private Label AddMetricRow(Panel parent, string labelText, string initialValue, int y)
            {
                parent.Controls.Add(new Label
                {
                    Text = labelText,
                    Location = new Point(S(14), S(y)),
                    Size = new Size(S(156), S(22)),
                    Font = new Font("Segoe UI", 9f),
                    ForeColor = Color.FromArgb(156, 156, 172)
                });
                var val = new Label
                {
                    Text = initialValue,
                    Location = new Point(S(174), S(y)),
                    Size = new Size(S(232), S(22)),
                    TextAlign = ContentAlignment.MiddleRight,
                    Font = new Font("Segoe UI", 9f, FontStyle.Bold),
                    ForeColor = Color.FromArgb(240, 240, 245)
                };
                parent.Controls.Add(val);
                return val;
            }

            private void AddButton(string text, int x, int width, bool primary, Action onClick)
            {
                Color bg = primary ? Color.FromArgb(229, 9, 20) : Color.FromArgb(38, 38, 48);
                Color hover = primary ? Color.FromArgb(246, 18, 29) : Color.FromArgb(52, 52, 66);
                var btn = new Button
                {
                    Text = text,
                    Location = new Point(S(x), S(272)),
                    Size = new Size(S(width), S(36)),
                    FlatStyle = FlatStyle.Flat,
                    BackColor = bg,
                    ForeColor = Color.White,
                    Font = new Font("Segoe UI", 9.5f, primary ? FontStyle.Bold : FontStyle.Regular),
                    Cursor = Cursors.Hand
                };
                btn.FlatAppearance.BorderSize = primary ? 0 : 1;
                btn.FlatAppearance.BorderColor = Color.FromArgb(58, 58, 72);
                btn.FlatAppearance.MouseOverBackColor = hover;
                btn.Click += delegate { onClick(); };
                _window.Controls.Add(btn);
            }

            private void HideToTray(bool showFirstBalloon)
            {
                // Calling Hide() alone removes the window from the taskbar natively in Win32
                // without toggling ShowInTaskbar (which would recreate the WinForms handle mid-event).
                _window.Hide();
                _trayIcon.Visible = true;
                if (showFirstBalloon && !_balloonShown)
                {
                    _balloonShown = true;
                    try
                    {
                        _trayIcon.ShowBalloonTip(
                            2800,
                            DisplayName,
                            "Sigue activo en la bandeja del sistema. Haz clic derecho en el icono para salir.",
                            ToolTipIcon.None
                        );
                    }
                    catch { }
                }
            }

            private void ToggleStatusWindow()
            {
                if (_window.Visible && _window.WindowState != FormWindowState.Minimized)
                {
                    HideToTray(false);
                }
                else
                {
                    ShowStatusWindow();
                }
            }

            private void ShowStatusWindow()
            {
                if (_window.WindowState == FormWindowState.Minimized)
                {
                    _window.WindowState = FormWindowState.Normal;
                }
                _window.Show();
                ApplyDarkTitleBar(_window.Handle);
                _window.BringToFront();
                _window.Activate();
                if (!_extracting) CheckHealthAsync();
            }

            private string ResolveWritableRuntimeDir(string runtimeId)
            {
                string folderName = "rt-" + runtimeId;
                string[] roots = new[]
                {
                    _dataDir,
                    Path.Combine(Path.GetTempPath(), AppId),
                    Path.Combine(_baseDir, ".notflix-runtime")
                };
                foreach (string root in roots)
                {
                    if (string.IsNullOrEmpty(root)) continue;
                    try
                    {
                        string target = Path.Combine(root, folderName);
                        Directory.CreateDirectory(target);
                        string probe = Path.Combine(target, ".write-test");
                        File.WriteAllText(probe, "ok");
                        File.Delete(probe);
                        return target;
                    }
                    catch { }
                }
                return null;
            }

            private static void CleanOldRuntimeDirs(string activeRuntimeDir)
            {
                try
                {
                    string parent = Path.GetDirectoryName(activeRuntimeDir);
                    if (string.IsNullOrEmpty(parent) || !Directory.Exists(parent)) return;
                    string activeFull = Path.GetFullPath(activeRuntimeDir);
                    foreach (string dir in Directory.GetDirectories(parent, "rt-*"))
                    {
                        try
                        {
                            if (!string.Equals(Path.GetFullPath(dir), activeFull, StringComparison.OrdinalIgnoreCase))
                            {
                                Directory.Delete(dir, true);
                            }
                        }
                        catch { }
                    }
                }
                catch { }
            }

            private void PrepareRuntimeAndStart()
            {
                // Unpacked portable folder mode (dev or legacy folder): run directly
                string localScript = Path.Combine(_baseDir, "notflix-engine.mjs");
                string localNode = Path.Combine(_baseDir, "node.exe");
                if (File.Exists(localScript) && File.Exists(localNode))
                {
                    _runtimeDir = _baseDir;
                    StartEngine();
                    return;
                }

                // Single-file standalone EXE mode: inspect embedded NFX1 archive trailer
                string exePath = Application.ExecutablePath;
                EmbeddedRuntimeHeader header = TryReadEmbeddedRuntime(exePath);
                if (header == null)
                {
                    _runtimeDir = _baseDir;
                    StartEngine();
                    return;
                }

                string targetDir = ResolveWritableRuntimeDir(header.RuntimeId);
                if (string.IsNullOrEmpty(targetDir))
                {
                    SetStatusUi("error", "● Sin permisos", "Notflix Server — Sin carpeta escribible", "● Error: no se pudo preparar el motor", "Sin permisos", "Sin permisos", "—");
                    Log("ERROR: No writable runtime cache directory available.");
                    return;
                }

                string readyMarker = Path.Combine(targetDir, ".ready");
                if (File.Exists(readyMarker) &&
                    File.Exists(Path.Combine(targetDir, "notflix-engine.mjs")) &&
                    File.Exists(Path.Combine(targetDir, "node.exe")))
                {
                    _runtimeDir = targetDir;
                    Log("Using cached runtime at " + _runtimeDir);
                    StartEngine();
                    return;
                }

                _extracting = true;
                SetStatusUi("starting", "● Preparando…", "Notflix Server — Preparando motor…", "● Preparando motor (primera vez)…", "Extrayendo motor…", "Preparando…", "Solo la primera vez");
                Log("Extracting embedded single-exe runtime " + header.RuntimeId + " to " + targetDir);

                ThreadPool.QueueUserWorkItem(delegate
                {
                    try
                    {
                        string fullTargetRoot = Path.GetFullPath(targetDir).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
                        using (var fs = new FileStream(exePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
                        using (var sub = new SubStream(fs, header.ZipOffset, header.ZipLength))
                        using (var archive = new ZipArchive(sub, ZipArchiveMode.Read, true))
                        {
                            int total = Math.Max(1, archive.Entries.Count);
                            int done = 0;
                            int lastPct = -1;
                            foreach (ZipArchiveEntry entry in archive.Entries)
                            {
                                if (_stopping) return;
                                string entryRel = entry.FullName.Replace('/', Path.DirectorySeparatorChar);
                                string destPath = Path.GetFullPath(Path.Combine(targetDir, entryRel));
                                if (!destPath.StartsWith(fullTargetRoot, StringComparison.OrdinalIgnoreCase)) continue;

                                if (string.IsNullOrEmpty(entry.Name))
                                {
                                    Directory.CreateDirectory(destPath);
                                }
                                else
                                {
                                    Directory.CreateDirectory(Path.GetDirectoryName(destPath));
                                    using (var src = entry.Open())
                                    using (var dst = new FileStream(destPath, FileMode.Create, FileAccess.Write, FileShare.None))
                                    {
                                        src.CopyTo(dst);
                                    }
                                }
                                done++;
                                int pct = (done * 100) / total;
                                if (pct >= lastPct + 10 || done == total)
                                {
                                    lastPct = pct;
                                    try
                                    {
                                        _window.BeginInvoke((Action)delegate
                                        {
                                            if (_stopping) return;
                                            SetStatusUi("starting", "● " + pct + "%", "Notflix Server — Preparando (" + pct + "%)", "● Preparando motor (" + pct + "%)…", "Extrayendo (" + pct + "%)…", "Preparando…", "Solo la primera vez");
                                        });
                                    }
                                    catch (InvalidOperationException) { }
                                }
                            }
                        }

                        File.WriteAllText(readyMarker, header.RuntimeId);
                        CleanOldRuntimeDirs(targetDir);
                        Log("Embedded runtime extracted successfully to " + targetDir);

                        _window.BeginInvoke((Action)delegate
                        {
                            _extracting = false;
                            if (_stopping) return;
                            _runtimeDir = targetDir;
                            StartEngine();
                        });
                    }
                    catch (Exception ex)
                    {
                        Log("ERROR extracting embedded runtime: " + ex);
                        try
                        {
                            _window.BeginInvoke((Action)delegate
                            {
                                _extracting = false;
                                SetStatusUi("error", "● Error", "Notflix Server — Error al extraer", "● Error al preparar el motor", "Error", "Error", "—");
                            });
                        }
                        catch (InvalidOperationException) { }
                    }
                });
            }

            private void SetStatusUi(string stateKind, string badgeText, string trayText, string menuText, string videoText, string p2pText, string sessionsText)
            {
                _badgeLabel.Text = badgeText;
                if (stateKind == "ok")
                {
                    _badgeLabel.BackColor = Color.FromArgb(16, 62, 42);
                    _badgeLabel.ForeColor = Color.FromArgb(110, 231, 183);
                }
                else if (stateKind == "error")
                {
                    _badgeLabel.BackColor = Color.FromArgb(74, 20, 26);
                    _badgeLabel.ForeColor = Color.FromArgb(252, 165, 165);
                }
                else
                {
                    _badgeLabel.BackColor = Color.FromArgb(52, 42, 16);
                    _badgeLabel.ForeColor = Color.FromArgb(253, 224, 71);
                }

                // NotifyIcon.Text limit is strictly 63 characters in WinForms
                _trayIcon.Text = trayText.Length > 63 ? trayText.Substring(0, 63) : trayText;
                _menuStatusItem.Text = menuText;
                if (videoText != null) _valVideo.Text = videoText;
                if (p2pText != null) _valP2p.Text = p2pText;
                if (sessionsText != null) _valSessions.Text = sessionsText;
            }

            private static string ResolveWritableLogPath(string preferredDataDir, string baseDir, out string resolvedDir)
            {
                string[] candidates = new[]
                {
                    preferredDataDir,
                    Path.Combine(Path.GetTempPath(), AppId),
                    baseDir
                };
                foreach (string dir in candidates)
                {
                    if (string.IsNullOrEmpty(dir)) continue;
                    try
                    {
                        Directory.CreateDirectory(dir);
                        string candidatePath = Path.Combine(dir, "server.log");
                        File.AppendAllText(candidatePath, "");
                        resolvedDir = dir;
                        return candidatePath;
                    }
                    catch { }
                }
                resolvedDir = baseDir ?? "";
                return null;
            }

            private void TrimLogIfLarge()
            {
                if (string.IsNullOrEmpty(_logPath)) return;
                try
                {
                    if (File.Exists(_logPath) && new FileInfo(_logPath).Length > 512 * 1024)
                    {
                        File.WriteAllText(_logPath, "[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] Log rotated" + Environment.NewLine);
                    }
                }
                catch { }
            }

            private void Log(string line)
            {
                if (string.IsNullOrEmpty(_logPath)) return;
                lock (_logLock)
                {
                    try
                    {
                        File.AppendAllText(
                            _logPath,
                            "[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] " + line + Environment.NewLine
                        );
                    }
                    catch { }
                }
            }

            private string ResolveNodeExe()
            {
                string localNode = Path.Combine(_runtimeDir, "node.exe");
                if (File.Exists(localNode)) return localNode;
                return "node.exe";
            }

            private string ResolveEngineScript()
            {
                string bundled = Path.Combine(_runtimeDir, "notflix-engine.mjs");
                if (File.Exists(bundled)) return bundled;
                string dev = Path.Combine(_baseDir, "server", "index.js");
                if (File.Exists(dev)) return dev;
                return bundled;
            }

            private void StartEngine()
            {
                StopEngine();
                SweepOrphanTempDirs();
                _stopping = false;
                SetStatusUi("starting", "● Iniciando…", "Notflix Server — Iniciando…", "● Iniciando motor local…", "Comprobando FFmpeg…", "Comprobando…", "HLS: 0  ·  P2P: 0");

                string nodeExe = ResolveNodeExe();
                string script = ResolveEngineScript();

                if (!File.Exists(script))
                {
                    SetStatusUi("error", "● Falta motor", "Notflix Server — Error (falta motor)", "● Error: falta notflix-engine.mjs", "No disponible", "No disponible", "—");
                    Log("ERROR: Engine script not found at " + script);
                    return;
                }

                try
                {
                    var psi = new ProcessStartInfo
                    {
                        FileName = nodeExe,
                        Arguments = "\"" + script + "\"",
                        WorkingDirectory = _runtimeDir,
                        UseShellExecute = false,
                        CreateNoWindow = true,
                        RedirectStandardOutput = true,
                        RedirectStandardError = true
                    };

                    // Prepend our own runtime folder to PATH so bundled ffmpeg.exe / ffprobe.exe are always found first
                    string currentPath = Environment.GetEnvironmentVariable("PATH") ?? "";
                    psi.EnvironmentVariables["PATH"] = _runtimeDir.TrimEnd('\\') + ";" + currentPath;
                    psi.EnvironmentVariables["PORT"] = _cfg.Port.ToString();
                    psi.EnvironmentVariables["NOTFLIX_SERVICE_MODE"] = "1";
                    if (_runtimeDir != _baseDir)
                    {
                        // Only the single-file EXE can be replaced by a newer one
                        psi.EnvironmentVariables["NOTFLIX_UPDATE_TARGET"] = "win-x64";
                        psi.EnvironmentVariables["NOTFLIX_UPDATE_DIR"] = _updateDir;
                    }
                    if (!string.IsNullOrEmpty(_cfg.AllowedOrigins))
                    {
                        psi.EnvironmentVariables["ALLOWED_ORIGINS"] = _cfg.AllowedOrigins;
                    }

                    var proc = new Process { StartInfo = psi, EnableRaisingEvents = true };
                    // Drain stdout/stderr without retaining URLs, torrent names, or tokens in logs
                    proc.OutputDataReceived += delegate { };
                    proc.ErrorDataReceived += delegate { };
                    proc.Exited += delegate
                    {
                        try
                        {
                            _window.BeginInvoke((Action)delegate
                            {
                                if (_stopping || _engineProc != proc) return;
                                Log("Engine exited with code " + proc.ExitCode);
                                if (proc.ExitCode == UpdateExitCode && ReadPendingUpdate())
                                {
                                    ExitService();
                                    return;
                                }
                                SetStatusUi(
                                    "error",
                                    "● Detenido",
                                    "Notflix Server — Detenido",
                                    "● Motor detenido (reintentando…)",
                                    "Detenido",
                                    "Detenido",
                                    "—"
                                );
                                if (++_restartCount > 5)
                                {
                                    Log("Max auto-restarts reached (5). Check if port " + _cfg.Port + " is busy.");
                                    return;
                                }
                                var delay = new System.Windows.Forms.Timer { Interval = 2500 };
                                delay.Tick += delegate
                                {
                                    delay.Stop();
                                    delay.Dispose();
                                    if (!_stopping && _engineProc == proc) StartEngine();
                                };
                                delay.Start();
                            });
                        }
                        catch (InvalidOperationException) { }
                    };

                    proc.Start();
                    _job.Assign(proc);
                    proc.BeginOutputReadLine();
                    proc.BeginErrorReadLine();
                    _engineProc = proc;
                    Log("Started engine PID " + proc.Id + " on port " + _cfg.Port);

                    // Fast initial health probe (350ms after spawn) so UI flips to "Conectado" almost instantly
                    var fastProbe = new System.Windows.Forms.Timer { Interval = 450 };
                    fastProbe.Tick += delegate
                    {
                        fastProbe.Stop();
                        fastProbe.Dispose();
                        if (!_stopping) CheckHealthAsync();
                    };
                    fastProbe.Start();
                }
                catch (Exception ex)
                {
                    SetStatusUi("error", "● Error", "Notflix Server — Error al iniciar", "● Error al iniciar motor", "Error", "Error", "—");
                    Log("EXCEPTION starting engine: " + ex.Message);
                }
            }

            private bool ReadPendingUpdate()
            {
                try
                {
                    string version = ExtractJsonString(File.ReadAllText(Path.Combine(_updateDir, "update.json")), "version");
                    string file = Path.Combine(_updateDir, "Notflix-Server-win-x64.exe");
                    if (string.IsNullOrEmpty(version) || !File.Exists(file)) return false;
                    _updateVersion = version;
                    _updateFile = file;
                    _updateArgs = _window.Visible ? "" : "--background";
                    return true;
                }
                catch { return false; }
            }

            private string RunningVersion()
            {
                try
                {
                    var req = (HttpWebRequest)WebRequest.Create(_healthUrl);
                    req.Proxy = null;
                    req.Timeout = 1800;
                    using (var res = (HttpWebResponse)req.GetResponse())
                    using (var reader = new StreamReader(res.GetResponseStream()))
                    {
                        return ExtractJsonString(reader.ReadToEnd(), "version");
                    }
                }
                catch { return null; }
            }

            private static Process StartExe(string exe, string args)
            {
                return Process.Start(new ProcessStartInfo { FileName = exe, Arguments = args, UseShellExecute = false });
            }

            /// <summary>
            /// Replaces this EXE (Windows lets a running one be renamed), starts the new version and stays
            /// until its engine answers. If it never does, the previous EXE goes back to its place.
            /// </summary>
            public void InstallPendingUpdate()
            {
                if (_updateFile == null) return;
                string exe = Application.ExecutablePath;
                string old = exe + ".old";
                string fresh = exe + ".new";
                bool moved = false;
                Process started = null;
                try
                {
                    File.Copy(_updateFile, fresh, true);
                    File.Delete(old);
                    File.Move(exe, old);
                    moved = true;
                    File.Move(fresh, exe);
                    started = StartExe(exe, _updateArgs);
                    // The first start unpacks the engine, which is slow on old disks
                    DateTime limit = DateTime.UtcNow.AddMinutes(10);
                    while (DateTime.UtcNow < limit)
                    {
                        if (RunningVersion() == _updateVersion)
                        {
                            Log("Updated to " + _updateVersion);
                            return;
                        }
                        if (started.HasExited)
                        {
                            if (started.ExitCode == 0) return; // The user closed it
                            break;
                        }
                        Thread.Sleep(1000);
                    }
                    Log("Version " + _updateVersion + " does not start; going back");
                }
                catch (Exception ex)
                {
                    Log("Update to " + _updateVersion + " failed: " + ex.Message);
                }

                try { File.WriteAllText(Path.Combine(_updateDir, "failed.txt"), _updateVersion); } catch { }
                try { if (started != null && !started.HasExited) { started.Kill(); started.WaitForExit(5000); } } catch { }
                try { File.Delete(fresh); } catch { }
                for (int i = 0; moved && i < 20; i++)
                {
                    try
                    {
                        File.Delete(exe);
                        File.Move(old, exe);
                        moved = false;
                    }
                    catch (Exception ex)
                    {
                        Log("Restoring the previous version: " + ex.Message);
                        Thread.Sleep(500);
                    }
                }
                StartExe(moved ? old : exe, _updateArgs);
            }

            /// <summary>The previous EXE cannot be deleted while it still watches this one start.</summary>
            private static void DeletePreviousExe()
            {
                string old = Application.ExecutablePath + ".old";
                ThreadPool.QueueUserWorkItem(delegate
                {
                    for (int i = 0; i < 150 && File.Exists(old); i++)
                    {
                        try { File.Delete(old); }
                        catch { Thread.Sleep(5000); }
                    }
                });
            }

            private static bool IsProcessAlive(int pid)
            {
                if (pid <= 0) return false;
                try
                {
                    using (var p = Process.GetProcessById(pid))
                    {
                        return !p.HasExited;
                    }
                }
                catch { return false; }
            }

            private void SweepOrphanTempDirs()
            {
                string tempRoot = Path.GetTempPath();
                string[] roots = new[]
                {
                    Path.Combine(tempRoot, "notflix-web-hls"),
                    Path.Combine(tempRoot, "notflix-web-p2p")
                };

                int removed = 0;
                DateTime nowUtc = DateTime.UtcNow;

                foreach (string root in roots)
                {
                    try
                    {
                        if (!Directory.Exists(root)) continue;
                        string fullRoot = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
                        foreach (string dir in Directory.GetDirectories(root))
                        {
                            try
                            {
                                string fullDir = Path.GetFullPath(dir);
                                if (!fullDir.StartsWith(fullRoot, StringComparison.OrdinalIgnoreCase)) continue;

                                bool shouldDelete = false;
                                string pidFile = Path.Combine(fullDir, ".notflix-pid");
                                if (File.Exists(pidFile))
                                {
                                    int pid;
                                    if (int.TryParse(File.ReadAllText(pidFile).Trim(), out pid) && !IsProcessAlive(pid))
                                    {
                                        shouldDelete = true;
                                    }
                                }
                                if (!shouldDelete && (nowUtc - Directory.GetLastWriteTimeUtc(fullDir)).TotalMinutes > 30.0)
                                {
                                    shouldDelete = true;
                                }
                                if (shouldDelete)
                                {
                                    Directory.Delete(fullDir, true);
                                    removed++;
                                }
                            }
                            catch { }
                        }
                    }
                    catch { }
                }

                if (removed > 0) Log("Swept " + removed + " orphan temp folder(s)");
            }

            private void TryGracefulShutdown()
            {
                try
                {
                    var req = (HttpWebRequest)WebRequest.Create(_shutdownUrl);
                    req.Method = "POST";
                    req.Proxy = null;
                    req.Headers["Origin"] = _localUrl;
                    req.ContentLength = 0;
                    req.Timeout = 2000;
                    req.ReadWriteTimeout = 2000;
                    using (var res = (HttpWebResponse)req.GetResponse()) { }
                }
                catch (Exception ex)
                {
                    Log("Graceful /api/shutdown failed: " + ex.Message);
                }
            }

            private void StopEngine()
            {
                var proc = _engineProc;
                _engineProc = null;
                if (proc == null)
                {
                    SweepOrphanTempDirs();
                    return;
                }
                try
                {
                    if (!proc.HasExited)
                    {
                        TryGracefulShutdown();
                        bool exitedCleanly = proc.WaitForExit(2500);
                        if (exitedCleanly)
                        {
                            Log("Engine PID " + proc.Id + " exited cleanly via /api/shutdown");
                        }
                        else if (!proc.HasExited)
                        {
                            Log("Engine PID " + proc.Id + " timed out; terminating process tree");
                            var killer = new ProcessStartInfo
                            {
                                FileName = "taskkill.exe",
                                Arguments = "/PID " + proc.Id + " /T /F",
                                UseShellExecute = false,
                                CreateNoWindow = true
                            };
                            using (var k = Process.Start(killer))
                            {
                                if (k != null) k.WaitForExit(3000);
                            }
                        }
                    }
                }
                catch { }
                try { proc.Dispose(); } catch { }
                SweepOrphanTempDirs();
            }

            private void RestartEngine()
            {
                _restartCount = 0;
                Log("Manual restart requested");
                StartEngine();
            }

            private static int ExtractJsonInt(string json, string key)
            {
                Match m = Regex.Match(json, "\"" + key + "\"\\s*:\\s*(\\d+)");
                int val;
                return m.Success && int.TryParse(m.Groups[1].Value, out val) ? val : 0;
            }

            private static string ExtractJsonString(string json, string key)
            {
                Match m = Regex.Match(json, "\"" + key + "\"\\s*:\\s*\"([^\"]+)\"");
                return m.Success ? m.Groups[1].Value : null;
            }

            /// <summary>Restart and Quit dispose the engine process while a health check may still be using it.</summary>
            private static bool HasEnded(Process proc)
            {
                try { return proc == null || proc.HasExited; }
                catch (InvalidOperationException) { return true; }
            }

            private void CheckHealthAsync()
            {
                if (Interlocked.Exchange(ref _checking, 1) != 0) return;
                var proc = _engineProc;
                ThreadPool.QueueUserWorkItem(delegate
                {
                    string stateKind = "starting";
                    string badge = L("● Iniciando…", "● Starting…");
                    string tray = L("Notflix Server — Iniciando…", "Notflix Server — Starting…");
                    string menu = L("● Iniciando en 127.0.0.1:", "● Starting on 127.0.0.1:") + _cfg.Port + "…";
                    string videoText = L("Comprobando FFmpeg…", "Checking FFmpeg…");
                    string p2pText = L("Comprobando…", "Checking…");
                    string sessionsText = "HLS: 0  ·  P2P: 0";
                    bool ok = false;

                    try
                    {
                        var req = (HttpWebRequest)WebRequest.Create(_healthUrl);
                        req.Proxy = null;
                        req.Timeout = 1800;
                        req.ReadWriteTimeout = 1800;
                        using (var res = (HttpWebResponse)req.GetResponse())
                        using (var reader = new StreamReader(res.GetResponseStream()))
                        {
                            string json = reader.ReadToEnd();
                            bool validPid = proc != null && !proc.HasExited &&
                                Regex.IsMatch(json, "\"pid\"\\s*:\\s*" + proc.Id + "(,|})");
                            if (!json.Contains("\"engine\":\"notflix-local\"") || !validPid)
                            {
                                stateKind = "error";
                                badge = L("● Puerto ocupado", "● Port in use");
                                tray = L("Notflix Server — Puerto ", "Notflix Server — Port ") + _cfg.Port + L(" ocupado", " in use");
                                menu = L("● Puerto ", "● Port ") + _cfg.Port + L(" ocupado por otro proceso", " used by another process");
                                videoText = L("Conflicto de puerto", "Port conflict");
                                p2pText = L("Detenido", "Stopped");
                                sessionsText = "—";
                            }
                            else
                            {
                                ok = true;
                                bool hasFfmpeg = json.Contains("\"ffmpeg\":true");
                                bool hasP2p = json.Contains("\"p2p\":true");
                                string hw = ExtractJsonString(json, "hwEncoder");
                                string hwLabel = string.IsNullOrEmpty(hw) ? "CPU" : hw.ToUpperInvariant();
                                int hlsCount = ExtractJsonInt(json, "activeHlsSessions");
                                int p2pCount = ExtractJsonInt(json, "activeP2pTorrents");

                                stateKind = "ok";
                                badge = L("● Conectado", "● Connected");
                                tray = L("Notflix Server — Conectado (", "Notflix Server — Connected (") + hwLabel + ")";
                                menu = L("● Conectado · 127.0.0.1:", "● Connected · 127.0.0.1:") + _cfg.Port + " · " + hwLabel;
                                videoText = hasFfmpeg ? ("FFmpeg + " + hwLabel) : L("Falta FFmpeg", "FFmpeg missing");
                                p2pText = hasP2p ? (p2pCount > 0 ? (L("Activo (", "Active (") + p2pCount + ")") : L("Listo", "Ready")) : L("No disponible", "Unavailable");
                                sessionsText = "HLS: " + hlsCount + "  ·  P2P: " + p2pCount;
                            }
                        }
                    }
                    catch
                    {
                        if (HasEnded(proc))
                        {
                            stateKind = "error";
                            badge = L("● Sin conexión", "● Offline");
                            tray = L("Notflix Server — Sin conexión", "Notflix Server — Offline");
                            menu = L("● Motor desconectado", "● Engine offline");
                            videoText = L("Detenido", "Stopped");
                            p2pText = L("Detenido", "Stopped");
                            sessionsText = "—";
                        }
                    }
                    finally
                    {
                        Interlocked.Exchange(ref _checking, 0);
                    }

                    try
                    {
                        _window.BeginInvoke((Action)delegate
                        {
                            if (_stopping || proc != _engineProc) return;
                            if (ok) _restartCount = 0;
                            SetStatusUi(stateKind, badge, tray, menu, videoText, p2pText, sessionsText);
                        });
                    }
                    catch (InvalidOperationException) { }
                });
            }

            private void OpenWeb()
            {
                string url = string.IsNullOrWhiteSpace(_cfg.WebUrl) ? DefaultWebUrl : _cfg.WebUrl.Trim();
                Log("Opening web URL: " + url);
                try
                {
                    Process.Start(new ProcessStartInfo
                    {
                        FileName = url,
                        UseShellExecute = true
                    });
                    return;
                }
                catch (Exception ex)
                {
                    Log("Process.Start(url) failed: " + ex.Message);
                }
                try
                {
                    Process.Start(new ProcessStartInfo
                    {
                        FileName = "explorer.exe",
                        Arguments = "\"" + url + "\"",
                        UseShellExecute = true
                    });
                    return;
                }
                catch (Exception ex)
                {
                    Log("explorer.exe fallback failed: " + ex.Message);
                }
                try
                {
                    Process.Start(new ProcessStartInfo
                    {
                        FileName = "cmd.exe",
                        Arguments = "/c start \"\" \"" + url + "\"",
                        CreateNoWindow = true,
                        UseShellExecute = false
                    });
                }
                catch (Exception ex)
                {
                    Log("cmd start fallback failed: " + ex.Message);
                }
            }

            private void CopyLocalUrl()
            {
                try
                {
                    Clipboard.SetText(_localUrl);
                    _trayIcon.ShowBalloonTip(1800, DisplayName, "Copiado: " + _localUrl, ToolTipIcon.None);
                }
                catch { }
            }

            private void OpenLog()
            {
                if (string.IsNullOrEmpty(_logPath)) return;
                try
                {
                    if (!File.Exists(_logPath)) File.WriteAllText(_logPath, "");
                    Process.Start("notepad.exe", "\"" + _logPath + "\"");
                }
                catch { }
            }

            private bool IsStartupEnabled()
            {
                try
                {
                    using (var key = Registry.CurrentUser.OpenSubKey(RunRegKey, false))
                    {
                        return key != null && key.GetValue(AppId) != null;
                    }
                }
                catch { return false; }
            }

            private void OnToggleStartup(object sender, EventArgs e)
            {
                SetStartupEnabled(!_menuStartupItem.Checked);
            }

            private void SetStartupEnabled(bool enable)
            {
                try
                {
                    using (var key = Registry.CurrentUser.OpenSubKey(RunRegKey, true))
                    {
                        if (key != null)
                        {
                            // Clean up legacy NotflixService autostart key so it never duplicates
                            key.DeleteValue(LegacyAppId, false);
                            if (enable) key.SetValue(AppId, StartupCommand());
                            else key.DeleteValue(AppId, false);
                        }
                    }
                    _syncingStartupUi = true;
                    _menuStartupItem.Checked = enable;
                    _chkStartup.Checked = enable;
                    _syncingStartupUi = false;
                }
                catch (Exception ex)
                {
                    Log("Failed to update Windows startup key: " + ex.Message);
                }
            }

            private void ExitService()
            {
                if (_stopping) return;
                _stopping = true;
                Log("Exiting Notflix Server completely");
                try { _healthTimer.Stop(); _healthTimer.Dispose(); } catch { }
                try { _signalTimer.Stop(); _signalTimer.Dispose(); } catch { }
                StopEngine();
                try { _job.Dispose(); } catch { }
                try { _showSignal.Dispose(); } catch { }
                try { _trayIcon.Visible = false; _trayIcon.Dispose(); } catch { }
                try { _window.Dispose(); } catch { }
                Application.Exit();
            }

            private static Icon CreateFallbackIcon()
            {
                const int s = 64;
                using (var bmp = new Bitmap(s, s))
                using (var g = Graphics.FromImage(bmp))
                {
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    g.Clear(Color.FromArgb(255, 11, 11, 14));
                    float xL = s * 0.22f, xR = s * 0.78f, yT = s * 0.12f, yB = s * 0.88f, barW = s * 0.20f;
                    using (var darkRed = new SolidBrush(Color.FromArgb(255, 178, 7, 16)))
                    using (var brightRed = new SolidBrush(Color.FromArgb(255, 229, 9, 20)))
                    {
                        g.FillRectangle(darkRed, xL, yT, barW, yB - yT);
                        g.FillRectangle(darkRed, xR - barW, yT, barW, yB - yT);
                        g.FillPolygon(brightRed, new[]
                        {
                            new PointF(xL, yT),
                            new PointF(xL + barW, yT),
                            new PointF(xR, yB),
                            new PointF(xR - barW, yB)
                        });
                    }
                    return Icon.FromHandle(bmp.GetHicon());
                }
            }
        }
    }
}

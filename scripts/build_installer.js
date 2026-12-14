const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const pkg = require('../package.json');
const { generateIcons } = require('./generate_icons');

const APP_VERSION = pkg.version || '1.2.84';

function findCscExe() {
  const candidates = [
    'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
    'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe'
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('Microsoft .NET Framework csc.exe not found on this Windows machine.');
}

function buildInstallerSource() {
  return `using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("Share Anywhere Setup")]
[assembly: AssemblyDescription("Installer for Share Anywhere (LocalShare) Desktop")]
[assembly: AssemblyProduct("Share Anywhere")]
[assembly: AssemblyCompany("Rohan Kapoor")]
[assembly: AssemblyVersion("${APP_VERSION}.0")]
[assembly: AssemblyFileVersion("${APP_VERSION}.0")]

namespace LocalShareSetup {
  public class SetupForm : Form {
    [DllImport("shell32.dll")]
    private static extern void SHChangeNotify(int wEventId, uint uFlags, IntPtr dwItem1, IntPtr dwItem2);

    private TextBox txtPath;
    private Button btnBrowse;
    private CheckBox chkDesktop;
    private CheckBox chkStartMenu;
    private CheckBox chkLaunch;
    private ProgressBar progressBar;
    private Label lblStatus;
    private Button btnInstall;
    private Button btnCancel;
    private bool isInstalling = false;

    public SetupForm() {
      Text = "Share Anywhere ${APP_VERSION} Setup";
      try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
      FormBorderStyle = FormBorderStyle.FixedDialog;
      MaximizeBox = false;
      StartPosition = FormStartPosition.CenterScreen;
      ClientSize = new Size(490, 325);
      BackColor = Color.FromArgb(248, 249, 251);
      Font = new Font("Segoe UI", 9.5f);

      var lblTitle = new Label {
        Text = "Install Share Anywhere",
        Font = new Font("Segoe UI", 15f, FontStyle.Bold),
        ForeColor = Color.FromArgb(24, 24, 27),
        Location = new Point(24, 20),
        AutoSize = true
      };

      var lblSub = new Label {
        Text = "Fast local file sharing, remote phone browsing, and live clipboard sync.",
        ForeColor = Color.FromArgb(95, 99, 104),
        Location = new Point(24, 52),
        Size = new Size(440, 22)
      };

      var lblFolder = new Label {
        Text = "Install folder:",
        ForeColor = Color.FromArgb(39, 39, 42),
        Location = new Point(24, 88),
        AutoSize = true
      };

      string defaultDir = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "Programs",
        "LocalShare"
      );

      txtPath = new TextBox {
        Text = defaultDir,
        Location = new Point(24, 110),
        Size = new Size(354, 26)
      };

      btnBrowse = new Button {
        Text = "Browse...",
        Location = new Point(386, 109),
        Size = new Size(80, 27)
      };
      btnBrowse.Click += (s, e) => {
        using (var dlg = new FolderBrowserDialog()) {
          dlg.Description = "Choose installation folder";
          dlg.SelectedPath = txtPath.Text;
          if (dlg.ShowDialog() == DialogResult.OK && !string.IsNullOrWhiteSpace(dlg.SelectedPath)) {
            txtPath.Text = dlg.SelectedPath;
          }
        }
      };

      chkDesktop = new CheckBox {
        Text = "Create Desktop shortcut",
        Checked = true,
        Location = new Point(24, 148),
        AutoSize = true
      };

      chkStartMenu = new CheckBox {
        Text = "Create Start Menu shortcut",
        Checked = true,
        Location = new Point(24, 174),
        AutoSize = true
      };

      chkLaunch = new CheckBox {
        Text = "Launch Share Anywhere after installation",
        Checked = true,
        Location = new Point(24, 200),
        AutoSize = true
      };

      progressBar = new ProgressBar {
        Location = new Point(24, 236),
        Size = new Size(442, 18),
        Minimum = 0,
        Maximum = 100,
        Value = 0
      };

      lblStatus = new Label {
        Text = "Ready to install.",
        ForeColor = Color.FromArgb(82, 82, 91),
        Location = new Point(24, 260),
        Size = new Size(442, 20)
      };

      btnInstall = new Button {
        Text = "Install",
        Location = new Point(290, 286),
        Size = new Size(86, 28),
        BackColor = Color.FromArgb(37, 99, 235),
        ForeColor = Color.White,
        FlatStyle = FlatStyle.Flat
      };
      btnInstall.FlatAppearance.BorderSize = 0;
      btnInstall.Click += async (s, e) => await RunInstall();

      btnCancel = new Button {
        Text = "Cancel",
        Location = new Point(382, 286),
        Size = new Size(84, 28)
      };
      btnCancel.Click += (s, e) => {
        if (!isInstalling) Close();
      };

      Controls.AddRange(new Control[] {
        lblTitle, lblSub, lblFolder, txtPath, btnBrowse,
        chkDesktop, chkStartMenu, chkLaunch,
        progressBar, lblStatus, btnInstall, btnCancel
      });
    }

    private static void CreateShortcut(string shortcutPath, string targetExe, string workDir, string iconLocation) {
      Type shellType = Type.GetTypeFromProgID("WScript.Shell");
      if (shellType == null) return;
      dynamic shell = Activator.CreateInstance(shellType);
      dynamic shortcut = shell.CreateShortcut(shortcutPath);
      shortcut.TargetPath = targetExe;
      shortcut.WorkingDirectory = workDir;
      shortcut.Description = "Share Anywhere (LocalShare)";
      shortcut.IconLocation = iconLocation;
      shortcut.Save();
    }

    private async Task RunInstall() {
      string installDir = (txtPath.Text ?? "").Trim();
      if (string.IsNullOrEmpty(installDir)) {
        MessageBox.Show("Please select an installation folder.", "Share Anywhere Setup", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        return;
      }

      isInstalling = true;
      btnInstall.Enabled = false;
      btnBrowse.Enabled = false;
      btnCancel.Enabled = false;
      txtPath.Enabled = false;
      lblStatus.Text = "Preparing installation...";

      try {
        await Task.Run(() => {
          foreach (var proc in Process.GetProcessesByName("LocalShare")) {
            try { proc.Kill(); proc.WaitForExit(3000); } catch { }
          }

          Directory.CreateDirectory(installDir);
          var asm = Assembly.GetExecutingAssembly();
          using (Stream stream = asm.GetManifestResourceStream("LocalSharePayload.zip")) {
            if (stream == null) throw new Exception("Embedded application payload is missing.");
            using (var archive = new ZipArchive(stream, ZipArchiveMode.Read)) {
              int total = Math.Max(1, archive.Entries.Count);
              int done = 0;
              string rootFull = Path.GetFullPath(installDir);
              if (!rootFull.EndsWith(Path.DirectorySeparatorChar.ToString())) {
                rootFull += Path.DirectorySeparatorChar;
              }
              foreach (var entry in archive.Entries) {
                string destPath = Path.GetFullPath(Path.Combine(installDir, entry.FullName));
                if (!destPath.StartsWith(rootFull, StringComparison.OrdinalIgnoreCase)) {
                  continue;
                }
                if (string.IsNullOrEmpty(entry.Name)) {
                  Directory.CreateDirectory(destPath);
                } else {
                  Directory.CreateDirectory(Path.GetDirectoryName(destPath));
                  entry.ExtractToFile(destPath, true);
                }
                done++;
                int pct = Math.Min(95, (int)((done * 95L) / total));
                if (done % 10 == 0 || done == total) {
                  BeginInvoke((Action)(() => {
                    progressBar.Value = pct;
                    lblStatus.Text = "Installing files... (" + done + "/" + total + ")";
                  }));
                }
              }
            }
          }

          string exePath = Path.Combine(installDir, "LocalShare.exe");
          string icoDestPath = Path.Combine(installDir, "app.ico");
          using (Stream iconStream = Assembly.GetExecutingAssembly().GetManifestResourceStream("LocalShareIcon.ico")) {
            if (iconStream != null) {
              using (var fsIcon = File.Create(icoDestPath)) {
                iconStream.CopyTo(fsIcon);
              }
            }
          }
          string shortcutIcon = File.Exists(icoDestPath) ? (icoDestPath + ",0") : (exePath + ",0");

          string desktopShortcut = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "Share Anywhere.lnk");
          string startMenuDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "Share Anywhere");
          string startMenuShortcut = Path.Combine(startMenuDir, "Share Anywhere.lnk");

          if (chkDesktop.Checked) {
            CreateShortcut(desktopShortcut, exePath, installDir, shortcutIcon);
          }
          if (chkStartMenu.Checked) {
            Directory.CreateDirectory(startMenuDir);
            CreateShortcut(startMenuShortcut, exePath, installDir, shortcutIcon);
          }
          try { SHChangeNotify(0x08000000, 0x0000, IntPtr.Zero, IntPtr.Zero); } catch { }

          string uninstallBat = Path.Combine(installDir, "Uninstall.cmd");
          string batContent = "@echo off\\r\\n"
            + "taskkill /F /IM LocalShare.exe >nul 2>&1\\r\\n"
            + "del /Q \\"" + desktopShortcut + "\\" >nul 2>&1\\r\\n"
            + "rmdir /S /Q \\"" + startMenuDir + "\\" >nul 2>&1\\r\\n"
            + "reg delete \\"HKCU\\\\Software\\\\Microsoft\\\\Windows\\\\CurrentVersion\\\\Uninstall\\\\LocalShare\\" /f >nul 2>&1\\r\\n"
            + "start \\"\\" /min cmd /c \\"timeout /t 2 >nul & rmdir /S /Q \\\\\\"" + installDir + "\\\\\\"\\"\\r\\n";
          File.WriteAllText(uninstallBat, batContent);

          using (var key = Registry.CurrentUser.CreateSubKey(@"Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\LocalShare")) {
            if (key != null) {
              key.SetValue("DisplayName", "Share Anywhere (LocalShare)");
              key.SetValue("DisplayVersion", "${APP_VERSION}");
              key.SetValue("Publisher", "Rohan Kapoor");
              key.SetValue("InstallLocation", installDir);
              key.SetValue("DisplayIcon", exePath);
              key.SetValue("UninstallString", "\\"" + uninstallBat + "\\"");
              key.SetValue("NoModify", 1, RegistryValueKind.DWord);
              key.SetValue("NoRepair", 1, RegistryValueKind.DWord);
            }
          }
        });

        progressBar.Value = 100;
        lblStatus.Text = "Installation complete!";

        if (chkLaunch.Checked) {
          string exePath = Path.Combine(installDir, "LocalShare.exe");
          if (File.Exists(exePath)) {
            Process.Start(new ProcessStartInfo(exePath) { WorkingDirectory = installDir, UseShellExecute = true });
          }
        }
        Close();
      } catch (Exception ex) {
        isInstalling = false;
        btnInstall.Enabled = true;
        btnBrowse.Enabled = true;
        btnCancel.Enabled = true;
        txtPath.Enabled = true;
        lblStatus.Text = "Installation failed.";
        MessageBox.Show("Installation failed: " + ex.Message, "Share Anywhere Setup", MessageBoxButtons.OK, MessageBoxIcon.Error);
      }
    }

    [STAThread]
    static void Main() {
      Application.EnableVisualStyles();
      Application.SetCompatibleTextRenderingDefault(false);
      Application.Run(new SetupForm());
    }
  }
}
`;
}

function buildInstaller() {
  const rootDir = path.resolve(__dirname, '..');
  const distAppDir = path.join(rootDir, 'dist', 'LocalShare-win32-x64');
  if (!fs.existsSync(path.join(distAppDir, 'LocalShare.exe'))) {
    throw new Error('dist/LocalShare-win32-x64/LocalShare.exe not found. Run npm run desktop:build first.');
  }

  const stageDir = path.join(rootDir, '.installer-stage');
  if (fs.existsSync(stageDir)) {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
  fs.mkdirSync(stageDir, { recursive: true });

  const zipPath = path.join(stageDir, 'LocalSharePayload.zip');
  const csPath = path.join(stageDir, 'LocalShareSetup.cs');
  const outInstaller = path.join(rootDir, 'dist', `LocalShare-Setup-${APP_VERSION}.exe`);

  try {
    // eslint-disable-next-line no-console
    console.info('[1/3] Compressing LocalShare-win32-x64 payload...');
    execFileSync('powershell.exe', [
      '-NoProfile',
      '-Command',
      `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory('${distAppDir.replace(/'/g, "''")}', '${zipPath.replace(/'/g, "''")}', [System.IO.Compression.CompressionLevel]::Optimal, $false)`
    ], { stdio: 'inherit' });

    // eslint-disable-next-line no-console
    console.info('[2/3] Compiling standalone Windows Setup executable...');
    const { icoPath } = generateIcons();
    fs.writeFileSync(csPath, buildInstallerSource(), 'utf8');
    const cscExe = findCscExe();
    execFileSync(cscExe, [
      '/nologo',
      '/optimize+',
      '/platform:x64',
      '/target:winexe',
      `/win32icon:${icoPath}`,
      '/r:System.dll',
      '/r:System.Drawing.dll',
      '/r:System.Windows.Forms.dll',
      '/r:System.IO.Compression.dll',
      '/r:System.IO.Compression.FileSystem.dll',
      `/resource:${zipPath},LocalSharePayload.zip`,
      `/resource:${icoPath},LocalShareIcon.ico`,
      `/out:${outInstaller}`,
      csPath
    ], { stdio: 'inherit' });

    if (!fs.existsSync(outInstaller)) {
      throw new Error(`Failed to produce installer at ${outInstaller}`);
    }
    const stat = fs.statSync(outInstaller);
    // eslint-disable-next-line no-console
    console.info(`[3/3] Installer ready: ${outInstaller} (${(stat.size / (1024 * 1024)).toFixed(2)} MB)`);
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  try {
    buildInstaller();
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('Installer build failed:', err);
    process.exit(1);
  }
}

module.exports = { buildInstaller };

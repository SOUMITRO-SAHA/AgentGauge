/**
 * Windows-native automation for AgentGauge.
 *
 * Drives the surfaces the WebView cannot see — the notification-area tray
 * icon, native window chrome, Task Scheduler registration — through
 * PowerShell 5.1 + UI Automation (UIA3) and schtasks/Register-ScheduledTask.
 * Every call runs a generated `.ps1` through `powershell -File` (never an
 * inline `-Command` string, whose quoting is fragile across spawn layers)
 * and returns parsed JSON.
 *
 * These helpers are Windows-only; importers must gate on `process.platform`.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const appDir = path.dirname(
  path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url)))),
);
const scriptDir = path.join(appDir, ".temp", "testing", "native");

export interface NativeWindow {
  readonly title: string;
  readonly pid: number;
  readonly className: string | null;
  readonly rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null;
}

export interface TrayElement {
  readonly name: string | null;
  readonly automationId: string | null;
  readonly className: string | null;
  readonly hasAgentGauge: boolean;
}

export interface TaskInfo {
  readonly exists: boolean;
  readonly state: string;
  readonly taskToRun: string;
  readonly logonTrigger: boolean;
  readonly running: boolean;
}

async function runScript(scriptName: string, script: string, args: string[] = []): Promise<string> {
  fs.mkdirSync(scriptDir, { recursive: true });
  const file = path.join(scriptDir, scriptName);
  fs.writeFileSync(file, script, "utf8");
  const { stdout } = await run("powershell", [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    file,
    ...args,
  ], { timeout: 60_000, windowsHide: true });
  return stdout;
}

function parseJson<T>(stdout: string): T {
  const start = stdout.indexOf("{");
  const arrayStart = stdout.indexOf("[");
  const from =
    start === -1 ? arrayStart : arrayStart === -1 ? start : Math.min(start, arrayStart);
  if (from === -1) throw new Error(`no JSON in PowerShell output: ${stdout.slice(0, 400)}`);
  return JSON.parse(stdout.slice(from)) as T;
}

/**
 * Wraps a parsed PowerShell value in an array when needed.
 *
 * `ConvertTo-Json` serializes a single-element collection as a bare object,
 * so every list-returning script must pass through here or a one-match query
 * collapses into a non-array.
 */
function asArray<T>(value: T | readonly T[] | undefined): readonly T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value as T];
}

const FIND_AGENTGAUGE_WINDOWS = `
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$root = [System.Windows.Automation.AutomationElement]::RootElement
$condition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Window)
$windows = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $condition)
$result = @()
foreach ($window in $windows) {
  $pid2 = $window.Current.ProcessId
  $proc = Get-Process -Id $pid2 -ErrorAction SilentlyContinue
  if ($proc -and $proc.ProcessName -match 'agentgauge') {
    $class = $null
    try { $class = $window.Current.ClassName } catch {}
    $rect = $null
    try {
      $r = $window.Current.BoundingRectangle
      $rect = @{ x = [int]$r.X; y = [int]$r.Y; width = [int]$r.Width; height = [int]$r.Height }
    } catch {}
    $result += @{ title = $window.Current.Name; pid = $pid2; className = $class; rect = $rect }
  }
}
$result | ConvertTo-Json -Depth 4 -Compress
`;

const DPI_AWARE_SNIPPET = `
try {
  Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();' -Name DpiAware -Namespace Win32Dpi -ErrorAction SilentlyContinue
  [Win32Dpi.DpiAware]::SetProcessDPIAware() | Out-Null
} catch {}
`;

/**
 * Finds the AgentGauge notification-area button in the taskbar or overflow flyout.
 *
 * Checks visible notification-area buttons (`NotifyItemIcon`) on `Shell_TrayWnd`
 * first (in case the icon is pinned). If not visible there, invokes the
 * `Show Hidden Icons` chevron via UIA `InvokePattern` (falling back to Win+B
 * + Enter only when the chevron is unavailable) and searches the overflow
 * island (`TopLevelWindowForOverflowXamlIsland` / `NotifyIconOverflowWindow`).
 * Sets `$trayHost` (the taskbar or overflow container), `$openedOverflow`
 * (whether ESC should close a flyout), and `$trayMatches` (matching tray
 * elements).
 */
const TRAY_OPEN_SNIPPET = `
${DPI_AWARE_SNIPPET}
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
$root = [System.Windows.Automation.AutomationElement]::RootElement
$btnCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
$trayWnd = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ClassNameProperty, 'Shell_TrayWnd')))
$trayHost = $null
$openedOverflow = $false
$trayMatches = New-Object System.Collections.Generic.List[System.Windows.Automation.AutomationElement]

if ($trayWnd) {
  $visibleBtns = $trayWnd.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
  foreach ($btn in $visibleBtns) {
    $aid = $btn.Current.AutomationId
    $cls = $btn.Current.ClassName
    $name = $btn.Current.Name
    if (($aid -eq 'NotifyItemIcon' -or $cls -like 'SystemTray.*') -and $cls -notlike 'Taskbar.*' -and $name -and $name -match 'AgentGauge') {
      $trayMatches.Add($btn)
      $trayHost = $trayWnd
    }
  }
}

if ($trayMatches.Count -eq 0) {
  $flyout = $null
  foreach ($className in @('TopLevelWindowForOverflowXamlIsland', 'NotifyIconOverflowWindow')) {
    $classCondition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ClassNameProperty, $className)
    $candidate = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $classCondition)
    if ($candidate) {
      $w = 0
      try { $w = $candidate.Current.BoundingRectangle.Width } catch {}
      if ($w -gt 0) { $flyout = $candidate; break }
    }
  }
  if (-not $flyout) {
    $chevron = $null
    if ($trayWnd) {
      foreach ($label in @('Show Hidden Icons', 'Notification Chevron')) {
        $c = $trayWnd.FindFirst([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, $label)))
        if ($c) { $chevron = $c; break }
      }
    }
    if ($chevron) {
      try {
        $chevron.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
        Start-Sleep -Milliseconds 700
      } catch {}
    } else {
      Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtra);' -Name Kbd -Namespace Win32Tray
      $release = 2
      [Win32Tray.Kbd]::keybd_event(0x5B, 0, 0, [UIntPtr]::Zero)
      [Win32Tray.Kbd]::keybd_event(0x42, 0, 0, [UIntPtr]::Zero)
      [Win32Tray.Kbd]::keybd_event(0x42, 0, $release, [UIntPtr]::Zero)
      [Win32Tray.Kbd]::keybd_event(0x5B, 0, $release, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 600
      [Win32Tray.Kbd]::keybd_event(0x0D, 0, 0, [UIntPtr]::Zero)
      [Win32Tray.Kbd]::keybd_event(0x0D, 0, $release, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 900
    }
    foreach ($className in @('TopLevelWindowForOverflowXamlIsland', 'NotifyIconOverflowWindow')) {
      $classCondition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ClassNameProperty, $className)
      $candidate = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $classCondition)
      if ($candidate) { $flyout = $candidate; break }
    }
  }
  if (-not $flyout) {
    $windowCondition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Window)
    $windows = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $windowCondition)
    foreach ($window in $windows) {
      $offscreen = $false
      try { $offscreen = $window.Current.BoundingRectangle.Width -le 0 } catch { $offscreen = $true }
      if ($offscreen) { continue }
      if ($window.Current.Name -match 'Overflow|Notify') { $flyout = $window; break }
    }
  }
  if ($flyout) {
    $trayHost = $flyout
    $openedOverflow = $true
    $ovBtns = $flyout.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
    foreach ($btn in $ovBtns) {
      $name = $btn.Current.Name
      if ($name -and $name -match 'AgentGauge') {
        $trayMatches.Add($btn)
      }
    }
  }
}
`;

const DUMP_TRAY = `
${TRAY_OPEN_SNIPPET}
$result = New-Object System.Collections.Generic.List[object]
foreach ($element in $trayMatches) {
  $rect = $element.Current.BoundingRectangle
  $result.Add(@{ name = $element.Current.Name; automationId = $element.Current.AutomationId; className = $element.Current.ClassName; hasAgentGauge = $true; rect = @{ x = [int]$rect.X; y = [int]$rect.Y; width = [int]$rect.Width; height = [int]$rect.Height } })
}
if ($openedOverflow) {
  [System.Windows.Forms.SendKeys]::SendWait('{ESC}')
}
Write-Output (@{ trayFound = [bool]$trayHost; matches = $result } | ConvertTo-Json -Depth 4 -Compress)
`;

const INVOKE_TRAY_MENU = `
param(
  [Parameter(Mandatory=$true)][string]$Action,
  [AllowEmptyString()][string]$Item = '',
  [string]$ScreenshotPath
)
Add-Type -AssemblyName System.Drawing
${TRAY_OPEN_SNIPPET}
if (-not $trayHost) { Write-Output (@{ found = $false } | ConvertTo-Json -Compress); exit 0 }

$target = $null
foreach ($candidate in $trayMatches) {
  $candidateRect = $candidate.Current.BoundingRectangle
  if ($candidateRect.Width -gt 0 -and $candidateRect.Height -gt 0) { $target = $candidate; break }
}
if (-not $target -and $trayMatches.Count -gt 0) { $target = $trayMatches[0] }
if (-not $target) {
  if ($openedOverflow) { [System.Windows.Forms.SendKeys]::SendWait('{ESC}') }
  Write-Output (@{ found = $false } | ConvertTo-Json -Compress)
  exit 0
}

if ($Action -eq 'leftclick') {
  try {
    $pattern = $target.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    $pattern.Invoke()
  } catch {
    $rect0 = $target.Current.BoundingRectangle
    Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtra);' -Name NativeMouse -Namespace Win32Tray
    Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);' -Name NativeCursor -Namespace Win32Tray
    [Win32Tray.NativeCursor]::SetCursorPos([int]($rect0.X + $rect0.Width/2), [int]($rect0.Y + $rect0.Height/2)) | Out-Null
    Start-Sleep -Milliseconds 150
    [Win32Tray.NativeMouse]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)
    [Win32Tray.NativeMouse]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)
  }
  Start-Sleep -Milliseconds 800
  Write-Output (@{ found = $true; invoked = 'left' } | ConvertTo-Json -Compress)
  exit 0
}

$rect = $target.Current.BoundingRectangle
Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtra);' -Name NativeMouse -Namespace Win32Tray
Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);' -Name NativeCursor -Namespace Win32Tray
[Win32Tray.NativeCursor]::SetCursorPos([int]($rect.X + $rect.Width/2), [int]($rect.Y + $rect.Height/2)) | Out-Null
Start-Sleep -Milliseconds 150
[Win32Tray.NativeMouse]::mouse_event(8, 0, 0, 0, [UIntPtr]::Zero)
[Win32Tray.NativeMouse]::mouse_event(16, 0, 0, 0, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 900

$root2 = [System.Windows.Automation.AutomationElement]::RootElement
$menuCondition = New-Object System.Windows.Automation.OrCondition(
  (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Menu)),
  (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ClassNameProperty, '#32768'))
)
$menu = $null
for ($attempt = 0; $attempt -lt 10 -and -not $menu; $attempt++) {
  $menu = $root2.FindFirst([System.Windows.Automation.TreeScope]::Children, $menuCondition)
  if (-not $menu) { Start-Sleep -Milliseconds 200 }
}
if (-not $menu) {
  [System.Windows.Forms.SendKeys]::SendWait('{ESC}')
  Write-Output (@{ found = $true; menu = $false; targetRect = @{ x = [int]$rect.X; y = [int]$rect.Y; w = [int]$rect.Width; h = [int]$rect.Height } } | ConvertTo-Json -Compress)
  exit 0
}

$items = New-Object System.Collections.Generic.List[string]
$menuRects = @{}
$itemCondition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::MenuItem)
$menuItems = $menu.FindAll([System.Windows.Automation.TreeScope]::Descendants, $itemCondition)
foreach ($menuItem in $menuItems) {
  $label = $menuItem.Current.Name
  if ($label) { $items.Add($label) }
}
if ($items.Count -eq 0) {
  Add-Type -MemberDefinition '
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
    [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] public static extern int GetMenuItemCount(IntPtr hMenu);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetMenuString(IntPtr hMenu, uint uIDItem, System.Text.StringBuilder lpString, int nMaxCount, uint uFlag);
    [DllImport("user32.dll")] public static extern bool GetMenuItemRect(IntPtr hWnd, IntPtr hMenu, uint uItem, out RECT lprcItem);
  ' -Name NativeMenu -Namespace Win32Tray -ErrorAction SilentlyContinue
  $menuHwnd = [IntPtr]$menu.Current.NativeWindowHandle
  $hMenu = [Win32Tray.NativeMenu]::SendMessage($menuHwnd, 0x01E1, [IntPtr]::Zero, [IntPtr]::Zero)
  if ($hMenu -ne [IntPtr]::Zero) {
    $count = [Win32Tray.NativeMenu]::GetMenuItemCount($hMenu)
    for ($idx = 0; $idx -lt $count; $idx++) {
      $buf = New-Object System.Text.StringBuilder 512
      $len = [Win32Tray.NativeMenu]::GetMenuString($hMenu, [uint32]$idx, $buf, 512, 0x00000400)
      if ($len -gt 0) {
        $text = $buf.ToString().Replace('&', '')
        $items.Add($text)
        $itemRect = New-Object Win32Tray.NativeMenu+RECT
        if ([Win32Tray.NativeMenu]::GetMenuItemRect([IntPtr]::Zero, $hMenu, [uint32]$idx, [ref]$itemRect)) {
          $menuRects[$text] = $itemRect
        }
      }
    }
  }
}

$screenshot = $null
if ($ScreenshotPath) {
  $menuRect = $menu.Current.BoundingRectangle
  $width = [int][Math]::Max($menuRect.Width, 60)
  $height = [int][Math]::Max($menuRect.Height, 40)
  $bitmap = New-Object System.Drawing.Bitmap($width, $height)
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  $graphics.CopyFromScreen([int]$menuRect.X, [int]$menuRect.Y, 0, 0, (New-Object System.Drawing.Size($width, $height)))
  $graphics.Dispose()
  $bitmap.Save($ScreenshotPath, [System.Drawing.Imaging.ImageFormat]::Png)
  $bitmap.Dispose()
  $screenshot = $ScreenshotPath
}

if ($Item -eq '') {
  Write-Output (@{ found = $true; menu = $true; items = $items; screenshot = $screenshot } | ConvertTo-Json -Depth 3 -Compress)
  [System.Windows.Forms.SendKeys]::SendWait('{ESC}')
  if ($openedOverflow) {
    Start-Sleep -Milliseconds 150
    [System.Windows.Forms.SendKeys]::SendWait('{ESC}')
  }
  exit 0
}

$chosen = $null
foreach ($menuItem2 in $menuItems) {
  if ($menuItem2.Current.Name -eq $Item) { $chosen = $menuItem2; break }
}
if ($chosen) {
  $chosen.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
} elseif ($menuRects.ContainsKey($Item)) {
  $ir = $menuRects[$Item]
  [Win32Tray.NativeCursor]::SetCursorPos([int](($ir.Left + $ir.Right) / 2), [int](($ir.Top + $ir.Bottom) / 2)) | Out-Null
  Start-Sleep -Milliseconds 150
  [Win32Tray.NativeMouse]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)
  [Win32Tray.NativeMouse]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)
} else {
  [System.Windows.Forms.SendKeys]::SendWait('{ESC}')
  Write-Output (@{ found = $true; menu = $true; items = $items; matched = $false } | ConvertTo-Json -Compress)
  exit 0
}
Start-Sleep -Milliseconds 800
Write-Output (@{ found = $true; menu = $true; items = $items; matched = $true; invoked = $Item } | ConvertTo-Json -Depth 3 -Compress)
exit 0
`;

const SCREENSHOT_WINDOW = `
param(
  [Parameter(Mandatory=$true)][string]$Title,
  [Parameter(Mandatory=$true)][string]$OutPath,
  [int]$TargetPid = 0
)
${DPI_AWARE_SNIPPET}
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$root = [System.Windows.Automation.AutomationElement]::RootElement
$windows = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
$target = $null
foreach ($window in $windows) {
  $wpid = $window.Current.ProcessId
  if ($TargetPid -gt 0 -and $wpid -ne $TargetPid) { continue }
  if ($window.Current.Name -match $Title) {
    $proc = Get-Process -Id $wpid -ErrorAction SilentlyContinue
    if ($proc -and $proc.ProcessName -match 'agentgauge') { $target = $window; break }
  }
}
if (-not $target) { Write-Output (@{ found = $false; reason = 'window not found' } | ConvertTo-Json -Compress); exit 0 }
$rect = $target.Current.BoundingRectangle
if ([double]::IsInfinity($rect.Width) -or [double]::IsNaN($rect.Width) -or [double]::IsInfinity($rect.Height) -or [double]::IsNaN($rect.Height) -or $rect.Width -le 0 -or $rect.Height -le 0) {
  Write-Output (@{ found = $false; reason = 'window minimized or zero-sized' } | ConvertTo-Json -Compress)
  exit 0
}
$width = [int]$rect.Width
$height = [int]$rect.Height
$bitmap = New-Object System.Drawing.Bitmap($width, $height)
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
$graphics.CopyFromScreen([int]$rect.X, [int]$rect.Y, 0, 0, (New-Object System.Drawing.Size($width, $height)))
$graphics.Dispose()
$bitmap.Save($OutPath, [System.Drawing.Imaging.ImageFormat]::Png)
$bitmap.Dispose()
Write-Output (@{ found = $true; path = $OutPath; width = $width; height = $height } | ConvertTo-Json -Compress)
`;

const SCREENSHOT_DESKTOP = `
param(
  [Parameter(Mandatory=$true)][string]$OutPath
)
${DPI_AWARE_SNIPPET}
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$width = [int]$bounds.Width
$height = [int]$bounds.Height
if ($width -le 0 -or $height -le 0) {
  Write-Output (@{ captured = $false; reason = 'empty display bounds' } | ConvertTo-Json -Compress)
  exit 0
}
$bitmap = New-Object System.Drawing.Bitmap($width, $height)
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
$graphics.CopyFromScreen([int]$bounds.X, [int]$bounds.Y, 0, 0, (New-Object System.Drawing.Size($width, $height)))
$graphics.Dispose()
$bitmap.Save($OutPath, [System.Drawing.Imaging.ImageFormat]::Png)
$bitmap.Dispose()
Write-Output (@{ captured = $true; path = $OutPath; width = $width; height = $height } | ConvertTo-Json -Compress)
`;

const TASK_INFO = `
param([Parameter(Mandatory=$true)][string]$Name)
$info = @{ exists = $false; state = ''; taskToRun = ''; logonTrigger = $false; running = $false }
$task = Get-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue
if ($task) {
  $info.exists = $true
  $info.state = [string]$task.State
  $action = $task.Actions | Select-Object -First 1
  if ($action) { $info.taskToRun = ('{0} {1}' -f $action.Execute, $action.Arguments).Trim() }
  $trigger = $task.Triggers | Select-Object -First 1
  if ($trigger -and ("$($trigger.CIMClass.CimClassName)" -match 'LogonTrigger')) { $info.logonTrigger = $true }
  $statusLine = schtasks /Query /TN $Name /FO LIST 2> $null | Select-String -Pattern 'Status:'
  if ($statusLine -match 'Running') { $info.running = $true }
}
$info | ConvertTo-Json -Compress
`;

const TASK_XML = `
param([Parameter(Mandatory=$true)][string]$Name)
$task = Get-ScheduledTask -TaskName $Name -ErrorAction Stop
$task | Export-ScheduledTask
`;

const TASK_REGISTER_XML = `
param(
  [Parameter(Mandatory=$true)][string]$Name,
  [Parameter(Mandatory=$true)][string]$XmlPath
)
$xml = Get-Content -Raw -Path $XmlPath
Register-ScheduledTask -TaskName $Name -Xml $xml -Force | Out-Null
Write-Output (@{ registered = $true } | ConvertTo-Json -Compress)
`;

const TASK_CONTROL = `
param(
  [Parameter(Mandatory=$true)][string]$Name,
  [Parameter(Mandatory=$true)][ValidateSet('start','stop','unregister')][string]$Verb
)
switch ($Verb) {
  'start' { Start-ScheduledTask -TaskName $Name; break }
  'stop' { Stop-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue; break }
  'unregister' { Unregister-ScheduledTask -TaskName $Name -Confirm:$false; break }
}
Write-Output (@{ verb = $Verb; ok = $true } | ConvertTo-Json -Compress)
`;

export interface TaskbarStatus {
  readonly present: boolean;
  readonly detail: string;
}

/**
 * Whether this session actually has a taskbar/notification area.
 *
 * Some remote or VM sessions run the shell without a taskbar (verified on
 * this machine: no `Shell_TrayWnd` window exists in the window station and
 * the desktop screenshot shows none). The tray scenarios cannot run there
 * and must be recorded as blocked rather than failed.
 */
export async function taskbarPresent(): Promise<TaskbarStatus> {
  const script = `
Add-Type -MemberDefinition '
[DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, System.Text.StringBuilder lpClassName, int nMaxCount);
public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
' -Name WinEnum -Namespace Win32Taskbar
$found = New-Object System.Collections.Generic.List[string]
$callback = {
  param($hWnd, $lParam)
  $className = New-Object System.Text.StringBuilder 256
  [Win32Taskbar.WinEnum]::GetClassName($hWnd, $className, 256) | Out-Null
  $cls = $className.ToString()
  if ($cls -match '^(Shell_TrayWnd|XamlExplorerHostIslandWindow)$') { $found.Add($cls) }
  return $true
}
[Win32Taskbar.WinEnum]::EnumWindows($callback, [IntPtr]::Zero) | Out-Null
Write-Output (@{ present = ($found.Count -gt 0); detail = ($found -join ',') } | ConvertTo-Json -Compress)
`;
  const stdout = await runScript("taskbar-status.ps1", script);
  return parseJson(stdout);
}

export async function listAgentGaugeWindows(): Promise<readonly NativeWindow[]> {
  const stdout = await runScript("find-windows.ps1", FIND_AGENTGAUGE_WINDOWS);
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return [];
  return asArray(parseJson<NativeWindow | readonly NativeWindow[]>(trimmed));
}

export async function trayStatus(): Promise<{ trayFound: boolean; matches: readonly TrayElement[] }> {
  const stdout = await runScript("dump-tray.ps1", DUMP_TRAY);
  const parsed = parseJson<{ trayFound: boolean; matches: readonly TrayElement[] }>(stdout);
  return { trayFound: parsed.trayFound, matches: asArray(parsed.matches) };
}

/**
 * Interacts with the AgentGauge tray icon.
 *
 * `leftclick` invokes the button (opens the window); `menu` opens the
 * context menu and returns every item name (with an optional screenshot);
 * `invoke` clicks one named menu item, verifying the full item list first.
 */
export async function trayAction(
  action: "leftclick" | "menu" | "invoke",
  item = "",
  screenshotPath?: string,
): Promise<Record<string, unknown>> {
  const args = ["-Action", action, "-Item", item];
  if (screenshotPath) args.push("-ScreenshotPath", screenshotPath);
  const stdout = await runScript("tray-action.ps1", INVOKE_TRAY_MENU, args);
  const parsed = parseJson<Record<string, unknown>>(stdout);
  if (Array.isArray(parsed.items) || parsed.items === undefined || parsed.items === null) {
    return parsed;
  }
  return { ...parsed, items: [parsed.items] };
}

export async function screenshotWindowByTitle(
  titlePattern: string,
  outPath: string,
  pid?: number,
): Promise<{ found: boolean; path?: string; width?: number; height?: number; reason?: string }> {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const args = ["-Title", titlePattern, "-OutPath", outPath];
  if (pid !== undefined && pid > 0) args.push("-TargetPid", String(pid));
  const stdout = await runScript("shot-window.ps1", SCREENSHOT_WINDOW, args);
  return parseJson(stdout);
}

/** Captures the primary desktop screen for diagnostic evidence (e.g. taskbar absence). */
export async function captureDesktopScreenshot(
  outPath: string,
): Promise<{ captured: boolean; path?: string; width?: number; height?: number; reason?: string }> {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const stdout = await runScript("shot-desktop.ps1", SCREENSHOT_DESKTOP, ["-OutPath", outPath]);
  return parseJson(stdout);
}

export async function taskInfo(name: string): Promise<TaskInfo> {
  const stdout = await runScript("task-info.ps1", TASK_INFO, ["-Name", name]);
  return parseJson(stdout);
}

export async function taskXml(name: string): Promise<string> {
  return runScript("task-xml.ps1", TASK_XML, ["-Name", name]);
}

export async function taskRegisterFromXml(name: string, xmlPath: string): Promise<void> {
  await runScript("task-register.ps1", TASK_REGISTER_XML, ["-Name", name, "-XmlPath", xmlPath]);
}

export async function taskControl(
  name: string,
  verb: "start" | "stop" | "unregister",
): Promise<void> {
  await runScript("task-control.ps1", TASK_CONTROL, ["-Name", name, "-Verb", verb]);
}

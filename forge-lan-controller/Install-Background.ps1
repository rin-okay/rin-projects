# Run once in PowerShell as the intended Windows account (administrator for firewall/boot trigger).
[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string]$Python,
  [string]$TaskName = 'Forge LAN Controller',
  [switch]$Remove
)
$ErrorActionPreference = 'Stop'
$base = $PSScriptRoot
if ($TaskName -notmatch '\A[A-Za-z0-9][A-Za-z0-9 ._-]{0,199}\z') {
  throw 'Task name must use letters, digits, spaces, dots, underscores or hyphens.'
}
$restartName = "$TaskName Restart"
if ($Remove) {
  Stop-ScheduledTask -TaskPath '\' -TaskName $restartName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskPath '\' -TaskName $restartName -Confirm:$false -ErrorAction SilentlyContinue
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  Remove-NetFirewallRule -DisplayName "$TaskName LAN" -ErrorAction SilentlyContinue
  return
}
$Python = (Resolve-Path -LiteralPath $Python).Path
if (-not (Test-Path -LiteralPath "$base\config.json")) { throw 'Run controller.py --init first.' }
$config = Get-Content -LiteralPath "$base\config.json" -Raw | ConvertFrom-Json
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
# S4U is mandatory. Do not substitute InteractiveToken or use a Startup folder shortcut.
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Limited
$action = New-ScheduledTaskAction -Execute $Python -Argument ('"{0}\controller.py" --config "{0}\config.json" --data "{0}\data" --restart-helper "{1}"' -f $base, $restartName) -WorkingDirectory $base
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$restartAction = New-ScheduledTaskAction -Execute $powershell -Argument ('-NoProfile -NonInteractive -File "{0}\Restart-Controller.ps1" -TaskName "{1}"' -f $base, $TaskName) -WorkingDirectory $base
$restartSettings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 2) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskPath '\' -TaskName $restartName -Action $restartAction -Principal $principal -Settings $restartSettings -Description 'On-demand noninteractive restart for Forge LAN Controller.' -Force | Out-Null
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Noninteractive LAN-only Forge controller; never run with an interactive token.' -Force | Out-Null
Remove-NetFirewallRule -DisplayName "$TaskName LAN" -ErrorAction SilentlyContinue
New-NetFirewallRule -DisplayName "$TaskName LAN" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 7869 -LocalAddress $config.bind -RemoteAddress $config.allowed_clients -Profile Private -Program $Python | Out-Null
Remove-NetFirewallRule -DisplayName "$TaskName Timeline LAN" -ErrorAction SilentlyContinue
New-NetFirewallRule -DisplayName "$TaskName Timeline LAN" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 7863 -LocalAddress $config.bind -RemoteAddress $config.allowed_clients -Profile Private -Program $Python | Out-Null
Start-ScheduledTask -TaskName $TaskName
Write-Host "Registered background task for $user. From another device open http://$($config.bind):7869 ."
Write-Host 'Check task status and data logs. The controller intentionally refuses the interactive desktop.'

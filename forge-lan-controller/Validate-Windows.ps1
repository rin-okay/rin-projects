param([Parameter(Mandatory=$true)][string]$Python)
$ErrorActionPreference='Stop'
$name='Forge LAN Controller Validation'
$user=[System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal=New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Limited
$action=New-ScheduledTaskAction -Execute (Resolve-Path -LiteralPath $Python).Path -Argument ('"{0}\tests\windows_smoke.py"' -f $PSScriptRoot) -WorkingDirectory $PSScriptRoot
Register-ScheduledTask -TaskName $name -Principal $principal -Action $action -Settings (New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 2)) -Force | Out-Null
$result=Join-Path $PSScriptRoot 'data\windows-smoke-result.json'
Remove-Item -LiteralPath $result -ErrorAction SilentlyContinue
try {
  Start-ScheduledTask -TaskName $name
  $deadline=(Get-Date).AddSeconds(45)
  while (-not (Test-Path -LiteralPath $result) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
  if (-not (Test-Path -LiteralPath $result)) { throw 'No result. Inspect Task Scheduler Last Run Result and batch-logon permissions.' }
  Get-Content -LiteralPath $result
  if (-not ((Get-Content -LiteralPath $result -Raw | ConvertFrom-Json).passed)) { throw 'Windows smoke validation failed.' }
} finally {
  Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue
}

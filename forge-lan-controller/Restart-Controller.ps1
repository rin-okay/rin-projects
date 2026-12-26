# Run only as the controller's separate on-demand S4U task.
param([Parameter(Mandatory=$true)][string]$TaskName)

$ErrorActionPreference = 'Stop'
$log = Join-Path $PSScriptRoot 'data\restart.log'

function Write-RestartLog($Message) {
    Add-Content -LiteralPath $log -Encoding UTF8 -Value "$(Get-Date -Format o) $Message"
}

try {
    # Give the controller time to return HTTP 202 before stopping its process.
    Start-Sleep -Milliseconds 1500
    Write-RestartLog "Restarting $TaskName."
    $task = Get-ScheduledTask -TaskPath '\' -TaskName $TaskName
    if ($task.State -eq 'Disabled') { throw 'The controller task is disabled.' }
    if ($task.State -in @('Running', 'Queued')) {
        Stop-ScheduledTask -InputObject $task
    }
    $deadline = (Get-Date).AddSeconds(30)
    do {
        $task = Get-ScheduledTask -TaskPath '\' -TaskName $TaskName
        if ($task.State -eq 'Ready') { break }
        if ((Get-Date) -ge $deadline) { throw 'Timed out waiting for the controller task to stop.' }
        Start-Sleep -Milliseconds 250
    } while ($true)
    Start-ScheduledTask -InputObject $task
    Write-RestartLog "Start requested for $TaskName."
} catch {
    Write-RestartLog "Restart failed. $($_.Exception.Message)"
    throw
}

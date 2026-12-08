# Run on Windows PowerShell. A native child verifies argv/UTF-8 bytes; it represents wsl.exe.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Open-Pharmacy-Windows.ps1')

function Assert($condition, [string]$failure) {
    if (-not $condition) { throw $failure }
}

$testRoot = Join-Path ([IO.Path]::GetTempPath()) ('pharmacy-wsl-transport-' + [Guid]::NewGuid())
[void](New-Item -ItemType Directory -Path $testRoot)
try {
    $child = Join-Path $testRoot 'test-wsl.exe'
    Add-Type -Language CSharp -OutputType ConsoleApplication -OutputAssembly $child -TypeDefinition @'
using System;
using System.Security.Cryptography;

public static class TrialBridgeTransportControl {
    public static int Main(string[] args) {
        string[] fixedArguments = {"--distribution", "Ubuntu-24.04", "--cd", "/", "--exec", "/usr/bin/python3", "-I", "-c"};
        if (args.Length != fixedArguments.Length + 1) return 90;
        for (int i = 0; i < fixedArguments.Length; i++) {
            if (args[i] != fixedArguments[i]) return 91;
        }
        if (args[8] != "exec(__import__('base64').b64decode('cGFzcw=='))") return 92;
        using (var input = Console.OpenStandardInput())
        using (var sha = SHA256.Create()) {
            var hash = BitConverter.ToString(sha.ComputeHash(input)).Replace("-", "").ToLowerInvariant();
            Console.WriteLine("OK " + hash + " " + hash);
        }
        Console.Error.WriteLine("synthetic diagnostic that must not be parsed or displayed");
        return 0;
    }
}
'@
    $request = @{ action = 'install'; archive = 'C:\RC Releases\合成 & trial\pharmacy-rc1-a-v2.tar.gz'; digest = 'a' * 64 }
    $bytes = [Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $request -Compress))
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $expected = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }

    $start = New-PharmacyBridgeStartInfo $child 'Ubuntu-24.04' 'pass'
    $operation = Start-PharmacyBridge $start $request
    try {
        Assert ($operation.Process.WaitForExit(15000)) 'Native transport timed out'
        $result = Read-PharmacyBridgeResult $operation.Process.ExitCode ($operation.Output.GetAwaiter().GetResult())
        Assert ($result.Admin -ceq $expected -and $result.POS -ceq $expected) 'UTF-8 stdin changed in transport'
    }
    finally { $operation.Process.Dispose() }

    $rejected = $false
    try { [void](New-PharmacyBridgeStartInfo $child 'Ubuntu --user root' 'pass') }
    catch { $rejected = $true }
    Assert $rejected 'An option was accepted as a distribution name'

    $rejected = $false
    try { [void](Read-PharmacyBridgeResult 0 ("OK $expected $expected`n" + 'unexpected-output')) }
    catch { $rejected = $true }
    Assert $rejected 'Unexpected child output passed verification'

    $form = New-PharmacyWindowsForm
    try {
        foreach ($name in @('Install', 'Resume', 'Archive', 'Distribution', 'Digest', 'Admin', 'POS')) {
            Assert ($null -ne $form.Controls[$name]) "Missing native control $name"
        }
        Assert (-not $form.Controls['Admin'].Enabled -and -not $form.Controls['POS'].Enabled) 'Browser shortcuts enabled without a verified stack'
    }
    finally { $form.Dispose() }

    Write-Output 'Windows native argv, UTF-8 stdin, output rejection and WinForms construction passed. WSL2/Docker not exercised.'
}
finally { Remove-Item -LiteralPath $testRoot -Recurse -Force }

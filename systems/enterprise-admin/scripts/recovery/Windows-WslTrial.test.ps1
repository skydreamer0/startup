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
    Add-Type -Language CSharp -ReferencedAssemblies System.Web.Extensions -OutputType ConsoleApplication -OutputAssembly $child -TypeDefinition @'
using System;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;

public static class TrialBridgeTransportControl {
    public static int Main(string[] args) {
        string[] fixedArguments = {"--distribution", "Ubuntu-24.04", "--cd", "/", "--exec", "/usr/bin/python3", "-I", "-c"};
        if (args.Length != fixedArguments.Length + 1) return 90;
        for (int i = 0; i < fixedArguments.Length; i++) {
            if (args[i] != fixedArguments[i]) return 91;
        }
        if (args[8] != "exec(__import__('base64').b64decode('cGFzcw=='))") return 92;
        using (var input = Console.OpenStandardInput())
        using (var buffer = new MemoryStream()) {
            input.CopyTo(buffer);
            var json = new UTF8Encoding(false, true).GetString(buffer.ToArray());
            if (json.Length == 0) return 97;
            // .NET Framework Process may append a UTF-8 BOM when it opens its
            // redirected standard input stream. Python's byte JSON parser accepts it.
            if (json[0] == '\uFEFF') json = json.Substring(1);
            if (json.Length == 0 || json[0] != '{') return 93;
            var request = new JavaScriptSerializer().DeserializeObject(json) as System.Collections.Generic.Dictionary<string, object>;
            if (request == null) return 94;
            if (request.Count == 1 && (string)request["action"] == "setup") {
                Console.WriteLine("OK SETUP");
                return 0;
            }
            if (request.Count != 3) return 94;
            if ((string)request["action"] != "install" || (string)request["digest"] != new string('a', 64)) return 95;
            if ((string)request["archive"] != "C:\\RC Releases\\合成 & trial\\pharmacy-rc1-a-v2.tar.gz") return 96;
        }
        Console.WriteLine("OK " + new string('a', 64) + " " + new string('b', 64));
        Console.Error.WriteLine("synthetic diagnostic that must not be parsed or displayed");
        return 0;
    }
}
'@
    $request = @{ action = 'install'; archive = 'C:\RC Releases\合成 & trial\pharmacy-rc1-a-v2.tar.gz'; digest = 'a' * 64 }
    $start = New-PharmacyBridgeStartInfo $child 'Ubuntu-24.04' 'pass'
    $operation = Start-PharmacyBridge $start $request
    try {
        Assert ($operation.Process.WaitForExit(15000)) 'Native transport timed out'
        Assert ($operation.Process.ExitCode -eq 0) ("Native argv/stdin exit code " + $operation.Process.ExitCode)
        $result = Read-PharmacyBridgeResult $operation.Process.ExitCode ($operation.Output.GetAwaiter().GetResult())
        Assert ($result.Admin -ceq ('a' * 64) -and $result.POS -ceq ('b' * 64)) 'UTF-8 stdin changed in transport'
    }
    finally { $operation.Process.Dispose() }

    $operation = Start-PharmacyBridge $start @{ action = 'setup' }
    try {
        Assert ($operation.Process.WaitForExit(15000)) 'Native setup transport timed out'
        $result = Read-PharmacyBridgeResult $operation.Process.ExitCode ($operation.Output.GetAwaiter().GetResult()) 'setup'
        Assert ($result.Setup -eq $true) 'Setup request did not use its own action and result'
    }
    finally { $operation.Process.Dispose() }

    $rejected = $false
    try { [void](New-PharmacyBridgeStartInfo $child 'Ubuntu --user root' 'pass') }
    catch { $rejected = $true }
    Assert $rejected 'An option was accepted as a distribution name'

    $rejected = $false
    $mockDigest = 'a' * 64
    try { [void](Read-PharmacyBridgeResult 0 ("OK $mockDigest $mockDigest`n" + 'unexpected-output')) }
    catch { $rejected = $true }
    Assert $rejected 'Unexpected child output passed verification'

    $form = New-PharmacyWindowsForm
    try {
        foreach ($name in @('Install', 'Resume', 'Archive', 'Distribution', 'Digest', 'Admin', 'POS', 'Setup')) {
            Assert ($null -ne $form.Controls[$name]) "Missing native control $name"
        }
        Assert (-not $form.Controls['Admin'].Enabled -and -not $form.Controls['POS'].Enabled -and -not $form.Controls['Setup'].Enabled) 'Browser or setup shortcuts enabled without a verified stack'
    }
    finally { $form.Dispose() }

    Write-Output 'Windows native argv, UTF-8 stdin, output rejection and WinForms construction passed. WSL2/Docker not exercised.'
}
finally { Remove-Item -LiteralPath $testRoot -Recurse -Force }

[CmdletBinding()]
param([switch]$Test)
$ErrorActionPreference = 'Stop'
Push-Location $PSScriptRoot
try {
    $vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
    $vs = & $vswhere -latest -products '*' -requires Microsoft.Component.MSBuild -property installationPath
    if (!$vs) { throw 'Install Visual Studio Build Tools with MSBuild and the Roslyn C# compiler.' }
    $compiler = "$vs\MSBuild\Current\Bin\Roslyn\csc.exe"
    $winmd = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\UnionMetadata\10.*\Windows.winmd" |
        Sort-Object { [version]$_.Directory.Name } -Descending | Select-Object -First 1
    if (!$winmd) { throw 'Install the Windows 10 or 11 SDK.' }
    $refs = @($winmd.FullName)
    foreach ($lib in 'System.Runtime','System.Runtime.InteropServices.WindowsRuntime','System.Runtime.WindowsRuntime','System.Threading.Tasks','System.Collections','System.IO','System.Threading','System.Runtime.Extensions','System.ObjectModel') {
        $found = Get-ChildItem "$env:SystemRoot\Microsoft.NET\assembly\GAC_MSIL\$lib\*\$lib.dll" | Select-Object -First 1
        $refs += $found.FullName
    }
    $refs += @('System.Security.dll','System.Windows.Forms.dll','System.Drawing.dll','System.Xml.Linq.dll','System.IO.Compression.dll','System.Web.Extensions.dll','Microsoft.CSharp.dll')
    $flags = @('/nologo','/langversion:latest','/optimize+','/platform:x64','/utf8output','/codepage:65001','/deterministic')
    $flags += $refs | ForEach-Object { "/reference:$_" }
    $sources = @(Get-ChildItem *.cs | ForEach-Object Name)
    $flags += @('/target:exe')
    if ($Test) {
        $flags += @('/out:..\KeyphoneTests.exe','/main:Keyphone.TestRunner')
        $sources += @(Get-ChildItem tests\*.cs | ForEach-Object FullName)
    } else {
        $flags += @('/out:..\KeyphoneHost.exe','/main:Keyphone.Host')
    }
    & $compiler @flags @sources
    if ($LASTEXITCODE) { throw "Keyphone build failed ($LASTEXITCODE)." }
    if ($Test) {
        & '..\KeyphoneTests.exe'
        if ($LASTEXITCODE) { throw "Keyphone tests failed ($LASTEXITCODE)." }
    }
} finally { Pop-Location }

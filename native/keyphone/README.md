# Windows device support

WhatsBackUp owns the tray, startup, desktop interface and installer. The x64 .NET Framework 4.8 helper uses Windows Bluetooth and portable storage APIs. It is packaged at `resources/app/native/KeyphoneHost.exe`. It has no browser, listening port, installer or independent startup entry. Electron starts the helper with private pipes and closes its input when quitting.

Build with Visual Studio Build Tools (MSBuild and Roslyn) and the Windows 10 or 11 SDK installed. From the repository root run the following.

```powershell
npm run build:keyphone
npm run test:keyphone
node tests/keyphone-native-smoke.cjs
npm test
```

The C# tests use synthetic archives. The smoke test exercises the preload and Electron IPC with synthetic responses, without touching a real phone. The real service is disabled during ordinary developer runs. `WB_KEYPHONE_TEST=1` selects a synthetic host in the desktop shell. Only use `WB_KEYPHONE_DEV=1` when intentionally testing an existing backup on the Windows account and after exiting the installed program.

To build a local installer, use `npm run dist`. The packaged binary must match the freshly compiled helper. The desktop release verifier checks this along with the regular application files. Keep local data and pairing records out of the installer.

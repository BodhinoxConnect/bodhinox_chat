# Bodhinox Connect for Android: build and release

## What this is
The app (package `in.bodhinoxconnect.app`) is a Trusted Web Activity: Chrome shows https://app.bodhinoxconnect.in full screen.
Website releases appear in it without an app update. Merging the website to `main` deploys to live customers.

## Files here
Only `twa-manifest.json` (the app settings), this file and `.gitignore` are saved in git. Everything else is generated.

## What the computer needs
- Node 24, and Bubblewrap CLI 1.28.1:

```powershell
npm install -g @bubblewrap/cli@1.28.1
```

- A 64-bit Java (JDK 17), and Android SDK platform 36 with build tools 36.1.0.
- Put both folders in `%USERPROFILE%\.bubblewrap\config.json` as `jdkPath` and `androidSdkPath`.
- Do not let Bubblewrap download Java: its copy is 32-bit.
- Do not reinstall platform 36 with the new `android.exe` tool. This project's Gradle cannot read its newer format.

## Make the project files
Open PowerShell in the repo folder. All commands below are run in the same window, inside `integrations\android`.

```powershell
cd integrations\android
```

Run this on a new computer and after every change to `twa-manifest.json`. Icons are downloaded from the live site,
so a new icon must be live first.

```powershell
bubblewrap update --skipVersionUpgrade --directory="$PWD" --manifest="$PWD\twa-manifest.json"
```

## Test build
Read the two folders from `config.json`:

```powershell
$env:JAVA_HOME = (Get-Content "$HOME\.bubblewrap\config.json" | ConvertFrom-Json).jdkPath
```

```powershell
$env:ANDROID_HOME = (Get-Content "$HOME\.bubblewrap\config.json" | ConvertFrom-Json).androidSdkPath
```

Build. The first time takes about 10 minutes, later about 1.

```powershell
.\gradlew.bat assembleDebug
```

Connect the phone (USB debugging on) or start the emulator, then install:

```powershell
adb install -r app\build\outputs\apk\debug\app-debug.apk
```

## Signed build
The upload key is the file `bodhinox-upload.keystore`, alias `upload`. Keep it outside every git folder, with one backup.
The key path in `twa-manifest.json` is only a placeholder. Replace the example below with your path, with no spaces in it.

```powershell
$Key = "X:\your-keys-folder\bodhinox-upload.keystore"
```

```powershell
bubblewrap build --signingKeyPath="$Key" --signingKeyAlias=upload
```

Type the password only when asked. It asks twice (key file and key); both are the same password. Never paste build output anywhere public: an error can show the password.
It makes two files here:

- `app-release-bundle.aab`: upload this to Google Play.
- `app-release-signed.apk`: install this on a phone to check it.

## New version
In `twa-manifest.json`, raise `appVersionCode` by 1 for every upload. Change `appVersion` (the name people see) when you like.
Then make the project files again, and do the signed build.

## Upload
These steps are yours, as are Google's fees and terms. In Play Console open the app, create a release
(internal testing first), add `app-release-bundle.aab`, and send it. Google signs the app again with its own key.

## The two fingerprints
The website file `public/.well-known/assetlinks.json` lists SHA-256 fingerprints (public, not secret):

1. The upload key's, now.
2. Google Play's app signing key, after the first upload. Copy it from the app signing page in Play Console.

Without them the app shows an address bar. A change goes live only when it is merged to `main`.
To read the upload key's fingerprint:

```powershell
& "$env:JAVA_HOME\bin\keytool.exe" -list -v -keystore "$Key" -alias upload
```

## If the key is lost or leaked
Installed apps keep working. Ask for an upload key reset in Play Console; you cannot upload until Google accepts it.
Set `$Key` to a new file name, then make the new key:

```powershell
& "$env:JAVA_HOME\bin\keytool.exe" -genkeypair -v -keystore "$Key" -alias upload -storetype PKCS12 -keyalg RSA -keysize 4096 -validity 10000
```

Make the certificate file that Play Console asks for:

```powershell
& "$env:JAVA_HOME\bin\keytool.exe" -export -rfc -keystore "$Key" -alias upload -file upload_certificate.pem
```

Then replace the old upload fingerprint in `assetlinks.json`.

## Yearly update
Around 31 August Google asks for a newer Android target level. Every July: update Bubblewrap, make the project files,
test, raise `appVersionCode`, build and upload.

```powershell
npm install -g @bubblewrap/cli@latest
```

## Common problems
- **Address bar in the app:** the fingerprint for that copy is missing from the live file. Then reinstall the app.
- **Build asks to update the project:** answer No, run "Make the project files", then build again.
  Answering Yes can change the version numbers.
- **Build runs out of memory:** close Docker, the local app and other heavy programs.
- **Phone not found:** unlock it and accept the "Allow USB debugging" question.
- **Install fails because the signatures differ:** remove the app, then install. You will need to sign in again.

```powershell
adb uninstall in.bodhinoxconnect.app
```

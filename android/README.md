# MyEiruv Android app (Google Play)

The Android app is a Trusted Web Activity: a small Android wrapper that opens https://myeiruv.org
full screen. Every change to the website shows up in the app right away, with no app update needed.

The settings for the app are in `twa-manifest.json` (read by Google's Bubblewrap tool).

## What's already set up in this repo
- `twa-manifest.json`: app name, package name `org.myeiruv.app`, colors, icons, home-screen shortcuts,
  location permission handled by Android (for "Check my location"), version 1.0.0 (code 1).
- `site-worker.js` serves `https://myeiruv.org/.well-known/assetlinks.json`. It's an empty list until
  you add the app's key fingerprint (see step 5). That file is what removes the browser address bar.
- `.assetsignore` keeps this `android/` folder off the public site.

**The package name `org.myeiruv.app` can never be changed once you upload to Play.** Change it in
`twa-manifest.json` and `site-worker.js` first if you want a different one.

## Build it (on your own computer)
1. Install Node.js and Bubblewrap: `npm install -g @bubblewrap/cli`
2. In this `android/` folder run `bubblewrap doctor`. The first run offers to download the Java JDK
   and Android SDK it needs. Say yes.
3. Make your upload key (keep the file and both passwords somewhere safe, never in this repo):
   `keytool -genkeypair -v -keystore myeiruv-upload.keystore -alias upload -keyalg RSA -keysize 2048 -validity 10000`
4. Run `bubblewrap update` (creates the Android project from `twa-manifest.json`), then
   `bubblewrap build`. You get `app-release-bundle.aab` (for Play) and `app-release-signed.apk`
   (to install on your own phone for a test).
5. In Play Console, create the app, upload the `.aab` to a testing track, then open
   Test and release > App integrity > App signing. Copy the SHA-256 of the
   "App signing key certificate" (and of the "Upload key certificate") into `ANDROID_FINGERPRINTS`
   in `site-worker.js`, and deploy the site. Check it with
   `bubblewrap fingerprint` or by opening https://myeiruv.org/.well-known/assetlinks.json.

Later versions: raise `appVersionCode` (and `appVersionName`) in `twa-manifest.json`, then
`bubblewrap update` and `bubblewrap build`. Only needed when the app's settings change, not for site changes.

Don't commit `myeiruv-upload.keystore`, the generated `app/` folder, or any `.aab`/`.apk`.

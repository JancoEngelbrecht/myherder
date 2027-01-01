# Real-device release check (10 minutes)

The automatic tests run a real browser at phone size, on bad networks, and every night also as a cheap touch phone with a slower processor (`E2E_PHONE=cheap`). What they cannot see is a real Android device: its own browser build, battery saving, the installed app icon, real airplane mode. This check covers that.

## When to do it

Both must be true:

1. **The app itself changed** in this release: the deploy run's "e2e-update" job ran (it is skipped when the app did not change).
2. The change touches **offline, sync, milk recording or the service worker** (the app-update code).

Then do it **right after the deploy**, outside milking times, before farmers start their next milking. Anyone with an admin or worker login can do it (the user or Kirslee). Use a real farm login, and delete the three test milkings at the end.

## Steps

Use an Android device, with the app installed from the site (not a browser tab). If it is not installed yet: open https://myherder.co.za in Chrome, menu → "Add to Home screen" / "Install app".

1. **Open the app.** If it shows "New version available", tap it and let it reload. On the profile screen, "App version" should be the new release.
2. **Log in** (if asked) and wait until the herd has loaded and the sync dot is green.
3. **Turn on airplane mode.**
4. **Record 3 milkings** for 3 different cows. Each should save at once; the sync dot turns red (no signal) with the number 3 on it (3 saves waiting).
5. **Close the app fully** (swipe it away from recent apps), wait 10 seconds, and **open it again**. The 3 milkings must still be there, and the dot still shows 3 waiting.
6. **Turn airplane mode off.** Within a minute the dot turns green (all sent). To send at once: tap the dot, then Sync Now.
7. **Check on the server:** open Milk History on another device or PC. The 3 milkings are there, with the right litres and cows.
8. **Update banner only outside forms:** this needs a later deploy with an app change. While a form is open (e.g. a milking or a treatment being typed), the update must **not** apply: the app shows "New version ready — it installs when you leave this screen", and installs only after you leave it. Check it on the next release that has one.
9. **Clean up:** delete the 3 test milkings (they count in the farm's totals).

## If something fails

Stop and note which step, the device model and Android version, and take a screenshot. Do not clear the app's data or reinstall: unsent milkings live only on that device. Report it, and a fix or a code rollback (see `testing-ci.md`, "Something broke after a deploy") is decided from there.

Paid real-device test clouds (BrowserStack and similar) are not used. Revisit if a device-specific bug ever reaches a farm.

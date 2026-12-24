# Privacy

Your trips are stored on your phone, with their items and packers' names. There are no accounts and no sign-in, and we don't track what you do. On Android, Google's scanner tells Google how it's working when you scan a share code.

Some things do leave your phone. Sharing a trip sends that trip to the people you share it with, packers' names included. A few other companies are involved in running the app. This page covers both.

## Sharing a trip

When you share a trip with someone, the two phones keep each other up to date by passing small encrypted messages back and forth.

- **No account, ever.** Sharing is a link or a QR code. Nobody signs up for anything.
- **Only trips you open to share.** Sharing starts when you open a trip's share screen, before you send the link, and even if you only open it to scan someone's code. The trip goes as a whole: its name, length, trip types and settings, its packers' names, its items, what's packed, and recent changes.
- **Anyone with the link can join.** Whoever has the link or QR code can see that trip, packers' names included, and change it, and the link doesn't expire. Send it only to people you want on the trip. The app you send it with may be able to see the link too.
- **We don't run a server.** The messages travel through free, public servers called relays. We don't own, operate, or pay for them.
- **The relays can't read your trips.** Each message is locked (end-to-end encrypted) so that only phones with the trip's link can open it. The relays can see your phone's internet address, when it connects, when a message is sent and how big it is, and random labels that stay the same for your phone and that trip.
- **A scrambled copy waits in between.** Your trip is always held on the phones. So a change can reach a phone that was closed when you made it, the relays also keep the latest scrambled copy of the trip from each phone. Those copies stay there, unreadable, until newer ones replace them or the relay clears them out. We don't control how long that takes.
- **Deleting a shared trip removes it from your phone only.** Everyone else keeps their copy.

## Files you export

If you export your trips, the app hands a single file to the system share sheet and you choose where it goes. The file isn't encrypted, so anyone who has it can read what's in it: your trips, their items and your packers' names. After version 1.0.15, the file holds no share links or trip keys, and importing a file never shares a trip. A trip that was shared comes back as your own copy.

**Keep files exported from version 1.0.15 or earlier private.** Whoever has one can also open the shared trips in it and change them. Updating the app doesn't change files you've already made.

If you aren't sure where an old file went:

1. Ask everyone on the trip to keep any file they export private, and to update once a version after 1.0.15 is out. Until they update, this is true of every new file they export too.
2. Once they have, for every shared trip that was in the file, have one person press and hold the trip on the home screen and choose Duplicate, then share the copy with the people who should have it. The copy has "(copy)" after its name, and nothing is marked packed. A trip counts as shared if anyone ever opened its share screen.
3. Everyone deletes the old trip, on every phone that has it, and any copy of it that was imported in version 1.0.15 or earlier, because those copies are still shared. Don't open its old link again: that brings the old trip back.

Once that's done for every shared trip in the file, whoever has it gets nothing you add from then on. Until then, they can still see your changes. It can't take back what they already have. The file still shows what was in it, and the relays may still hold a locked copy of the old trip, as last sent, which the old key opens until the relay clears it out. If you no longer need an old file, delete it.

## Where else your data can go

- **In your own iCloud or Android backup, if you have it on.** Like any app, this app's data is included in the device backup your platform makes for you. That backup is yours. It runs on your account, which you control. We don't operate it and can't see it.
- **A label on the links in More from Josh Approved.** Those links pass through joshapproved.com on the way to the App Store or Google Play, and they carry the name of this app so the stores can count, in total, how many installs our apps send each other. The label names this app, never you, and the app records nothing about the tap.

## Other companies involved

- **Expo, in version 1.0.15 and earlier.** Expo makes the update tool built into those versions. Each time they start, they ask Expo's servers whether there's an update. Expo receives your internet address, the app version, whether you're on iPhone or Android, and a random ID created for your copy of the app. If the app failed to start last time, Expo also gets part of the error message. Your trips aren't part of this check. Expo says it doesn't use this for advertising or combine it with data from other apps. Later versions have the update tool turned off and don't contact Expo.
- **Google, when you scan a share code on Android.** The app uses Google's barcode reader. The picture stays on your phone. The reader tells Google how it's working: your phone model and system version, the app's name and version, a random ID, details such as the picture size, and its speed and errors. Like any connection, it also shows Google your internet address. There's no setting to turn that off. On iPhone, Apple's scanner does this job on the phone.
- **Apple or Google, for tips and ratings.** The app contacts their store when you open Support, to show the tip amounts, and when it asks if you'd like to rate it. They handle any payment or review. We never see your card details.
- **The public relays, if you share or join a trip.** What they can see is described above.

## What we hold

We don't have your trips, and we can't read them. What we do have is the feedback people email us, and what Apple and Google show every developer (and Expo, for version 1.0.15 and earlier): totals, such as how many people installed an app, plus crash reports, tips and reviews.

A feedback email comes from your own mail app, so we get your address and whatever you wrote. It includes your app version, phone model, system version, language, and the time. If you're reporting a bug, it also includes a short technical log unless you turn that off. The app leaves what's in your trips out of that log, and you can read it before you send it.

We don't sell any of this, and there are no ads.

## Questions

Email [feedback@joshapproved.com](mailto:feedback@joshapproved.com). The source code is public at https://github.com/josh-approved/packing-list.

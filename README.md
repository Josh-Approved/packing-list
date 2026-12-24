# Packing List

A packing checklist that builds itself from the kind of trip you're taking.

## What it is

Pick how long you're going and what kind of trip it is: beach, business, hiking, cold weather, kids along. Packing List composes a checklist with sensible quantities (one pair of socks a day, one passport, two swimsuits). Adjust anything, add your own items, split the list across the people you're packing for, and check things off as you go.

## Who it's for

Anyone who packs more than once a year and is tired of either over-packing or forgetting the charger. It's for people who want a list that's already mostly right, not a blank notes page.

## How to get it

Get it on the [App Store](https://apps.apple.com/app/id6770051644) and [Google Play](https://play.google.com/store/apps/details?id=com.joshapproved.packinglist), no account, nothing to sign up for. One link picks the right store for your phone: [joshapproved.com/apps/packing-list](https://joshapproved.com/apps/packing-list).

Or run it locally, see below.

## Run it locally

```
git clone https://github.com/josh-approved/packing-list.git
cd packing-list
npm install
npm run ios        # or: npm run android, or: npx expo start
```

Requires Node and the Expo tooling (plus Xcode for the iOS simulator, or Android Studio for the Android emulator).

## Privacy

We never see your trips. When you share a trip, changes pass between your phones end-to-end encrypted, through free public infrastructure we don't run and can't read. Anyone who has the trip's link can see and change it, packers' names included. No accounts, no ads, and we don't track what you do.

Three things to know:

- **Keep files exported from version 1.0.15 or earlier private.** Whoever has one can also open the shared trips in it and change them, even after you update the app. [PRIVACY.md](PRIVACY.md#files-you-export) says what you can do.
- **Version 1.0.15 and earlier check for updates each time they start.** That goes to Expo, which makes the update tool, with a random ID for your copy of the app and, if the last start failed, part of the error message. Later versions don't contact Expo.
- **On Android, scanning a share code uses Google's scanner.** The picture stays on your phone, but the scanner tells Google your phone model, a random ID and how well it's working.

[PRIVACY.md](PRIVACY.md) has the rest, including the other companies involved.

## License

MIT, see [LICENSE](LICENSE).

## Feedback

Email [feedback@joshapproved.com](mailto:feedback@joshapproved.com). If the app saved you a repacked bag, there's an optional tip jar in the app.

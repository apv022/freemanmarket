# Selling a pen on January 3

You hold up a pen. A stranger points an iPhone at your Pixel, taps Pay, and both screens turn green.

## Before the day

1. Open the site on the Pixel in Vanadium and choose **Install app** or **Add to home screen**. Open it from the home screen from then on. A browser tab and an installed app may not share data, so set it up in the one you will use.
2. Tap **Start selling**. If you have a Nostr account, sign in with your signer app. If not, tap **No, make me one** and type a name.
   With a signer app, every new code needs that app and a relay to answer. An account made on the phone needs neither, which is safer in a room with bad signal.
3. Paste your Lightning address from Cake Wallet. It ends in `@cake.cash`. Tap **Test it**. You want to read "Works, and confirms payments by itself."
4. Pen, 500 sats, a photo of the real pen.
5. Tap the face at the top, then **Manage accounts**, make a backup, and keep it in your password manager.
6. Do the real-phone rehearsal at the end of this page.

## At the table

1. Open the app. Tap **Check everything**. You want "You're ready to sell."
2. Hold out the phone. The code stays lit while the page is open.
3. The line under the code tells you what is happening: *Ready*, *Someone is looking at it*, *They're paying now*.
4. The whole screen turns green. Hand over the pen. **Next customer** already has a fresh code.

What to say: "Point your camera at this. Tap Pay. That's it." Then: "Now tap Sell something yourself."

## When something goes wrong

| What you see | What to do |
|---|---|
| The buyer's camera opens nothing, or the page won't load for them | Tap **Lightning wallet** under the code. They scan it from inside their wallet. Your screen still turns green. |
| Their Pay button opens no wallet | On their page: **Copy invoice**, then paste it in the wallet. Or use the Lightning wallet code. |
| "Can't reach your wallet" | Your phone has no signal or the wallet's server is down. Look in Cake Wallet. If the sats are there, tap **I got the money**. Otherwise wait: it catches up by itself. |
| "No code yet" | Same cause. Switch to mobile data and tap **Try now**. |
| Your phone locked, or the app closed | Open it again. A sale paid in the meantime turns green within a second or two. |
| They say they paid, your screen isn't green | Look in Cake Wallet. Never go by their screenshot. |
| Nothing works at all | **More**, then **Practice with fake money** shows the idea. Yellow and black stripes, never green. |

A code lasts about ten minutes and swaps itself before it runs out. If someone pays an older code, you still see it.

Only an amount in your own wallet turns the screen green. The one exception is your own tap on **I got the money**, and then both screens say it was marked by hand.

## Questions people ask

- **Who holds the money?** Nobody in between. It goes from their wallet to yours.
- **Do you need Nostr running?** Listings, photos and messages use it. The sale itself is inside the code, so it works with every relay down.
- **Refunds?** There are none built in. You can send money back like any other payment.
- **Who runs the server?** It is a folder of plain files anyone can host. Whoever hosts a copy can change it, so check the build hash in `BUILD_HASH.json`.
- **iPhone from the App Store?** Not needed. It is a web page that can be added to the home screen.

## Rehearse on real phones first

None of this can be proved on a test machine. Pixel, one borrowed iPhone with a Lightning wallet holding a few thousand sats, about eight small payments. Do them in this order:

1. **Set up on the Pixel.** Does **Test it** accept the cake.cash address and say it confirms by itself?
2. **Practice.** Pixel in practice mode, iPhone scans, taps the yellow button. Both show stripes.
3. **One real pen.** iPhone camera, **Pay 500 sats**, approve. Does the wallet open with 500 filled in? Do both screens go green?
4. **Come back late.** Pay, then stay in the wallet for a minute before going back to Safari.
5. **Lock the Pixel** while they pay. Unlock it.
6. **Backup plan.** **Lightning wallet**, scan from inside the wallet.
7. **Bad signal.** Pixel in airplane mode while they pay, then off again.
8. **The room.** Dim light, arm's length, their camera. Does the code scan first time? Can you hear the sound?
9. **Sell something yourself** on the iPhone, start to finish.
10. **One online order.** List something small with shipping. On the iPhone, open it, tap **Ask to buy**, say yes on the Pixel, then close the app on the Pixel. Pay on the iPhone. Open the Pixel again. Does the order say Paid by itself, or does it ask you to look in Cake Wallet?

If step 1 says it can't confirm by itself, the demo still works, but you check Cake Wallet for each sale. Tell whoever is working on this before the day.

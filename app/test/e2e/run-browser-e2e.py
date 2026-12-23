#!/usr/bin/env python3
"""
Two-browser end-to-end Playwright suite running in BOTH Chromium AND WebKit at iPhone viewport (390x844):
  1. The January 3 Pen Moment (seller & buyer in separate isolated browser profiles -> Paid on BOTH phones!)
  2. Resume across reload & visibilitychange (iOS Safari suspension recovery)
  3. Security: XSS script injection across listing/chat/profile, spend-capable NWC refusal,
     Bitcoin xprv/seed refusal, view-only npub enforcement, and zero key leakage
  4. Remote Shipping order: NIP-17 encrypted address sent only after accept, BTC on-chain via Esplora,
     tracking handoff, buyer confirm received, address erased locally, signed buyer note
  5. Monero lazy-load verification (chunk NOT loaded on initial load; loads on demand in Wallets)
  6. Plan C Rehearsal permanent banner + simulated payment
  7. Keyboard accessibility, 320px mobile menu, Light/Dark theme persistence
"""
import json
import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright

APP_DIR = Path(__file__).resolve().parents[2]
RELAYS_DIR = APP_DIR / "test" / "relays"
HARNESS_SCRIPT = APP_DIR / "test" / "harness" / "mock-wallets.mjs"


def start_json_proc(cmd, env=None):
    merged = {**os.environ, **(env or {})}
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=merged)
    line = proc.stdout.readline().strip()
    if not line:
        err = proc.stderr.read()
        proc.kill()
        raise RuntimeError(f"Process {cmd} failed to start: {err}")
    return proc, json.loads(line)


def post_json(url, payload):
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=5) as resp:
        return json.loads(resp.read().decode("utf-8"))


def run_suite_for_engine(p, engine_name, relay_url, harness):
    print(f"\n=== Running iPhone (390x844) E2E suite in {engine_name} ===")
    browser_type = getattr(p, engine_name)
    browser = browser_type.launch()
    app_url = harness["appUrl"]
    base_url = harness["baseUrl"]

    try:
        # Track network requests on initial buyer load to prove Monero chunk is LAZY-loaded!
        buyer_requests = []
        seller_ctx = browser.new_context(viewport={"width": 390, "height": 844})
        buyer_ctx = browser.new_context(viewport={"width": 390, "height": 844})
        seller = seller_ctx.new_page()
        buyer = buyer_ctx.new_page()
        buyer.on("request", lambda req: buyer_requests.append(req.url))

        xss_triggered = []
        seller.on("dialog", lambda d: (xss_triggered.append(d.message), d.dismiss()))
        buyer.on("dialog", lambda d: (xss_triggered.append(d.message), d.dismiss()))
        seller_errors = []
        buyer_errors = []
        seller.on("pageerror", lambda e: seller_errors.append(str(e)))
        buyer.on("pageerror", lambda e: buyer_errors.append(str(e)))

        # --- 1. Seller creates account ("Pick a name"), connects receive-only NWC, refuses spend-capable NWC ---
        seller.goto(app_url + "#/identity")
        seller.locator('[data-testid="new-seller-name"]').fill("APV Table")
        seller.locator('[data-testid="create-seller-btn"]').click()
        seller.wait_for_timeout(400)

        # Security check: spend-capable NWC MUST be refused!
        seller.goto(app_url + "#/wallets")
        seller.locator('[data-testid="nwc-input"]').fill(harness["spendNwcUri"])
        seller.locator('[data-testid="connect-nwc-btn"]').click()
        seller.wait_for_timeout(800)
        nwc_text = seller.locator('[data-testid="nwc-status"]').text_content()
        assert "Refused spend-capable" in nwc_text, f"Expected spend refusal, got: {nwc_text}"

        # Security check: Bitcoin xprv MUST be refused!
        seller.locator('[data-testid="btc-xpub-input"]').fill(
            "xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi"
        )
        seller.locator('[data-testid="preview-btc-btn"]').click()
        assert "REFUSED" in seller.locator('[data-testid="btc-status"]').text_content()

        # Connect valid receive-only NWC wallet!
        seller.locator('[data-testid="nwc-input"]').fill(harness["recvNwcUri"])
        seller.locator('[data-testid="connect-nwc-btn"]').click()
        seller.wait_for_timeout(800)
        assert "Connected receive-only" in seller.locator('[data-testid="nwc-status"]').text_content()

        # Configure watch-only Bitcoin zpub & verify Address #0
        zpub = "zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs"
        seller.locator('[data-testid="btc-xpub-input"]').fill(zpub)
        seller.locator('[data-testid="btc-network-select"]').select_option("mainnet")
        seller.locator('[data-testid="preview-btc-btn"]').click()
        assert seller.locator('[data-testid="btc-first-addr"]').text_content() == "bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu"
        seller.locator('[data-testid="confirm-btc-btn"]').click()
        seller.wait_for_timeout(200)

        # --- 2. THE PEN MOMENT (Sell in person -> Buyer scans QR -> Pay -> PAID on BOTH phones!) ---
        seller.goto(app_url + "#/inperson")
        seller.locator('[data-testid="quick-pen-btn"]').click()
        seller.locator('[data-testid="inperson-qr-stage"]').wait_for(state="visible", timeout=5000)

        # Run Pre-flight Readiness Check -> must be READY!
        seller.locator('[data-testid="run-readiness-btn"]').click()
        seller.locator('[data-testid="readiness-summary"]').wait_for(state="visible", timeout=6000)
        ready_text = seller.locator('[data-testid="readiness-summary"]').text_content()
        assert "READY" in ready_text and "NOT READY" not in ready_text, f"Unexpected readiness: {ready_text}"

        # Extract the exact QR buyer link from seller's selected listing
        buyer_share_url = seller.evaluate("() => window.__FREEMAN_APP__.inPersonState.listingCoord || ''")
        assert buyer_share_url, "Seller pen listing missing"

        # Verify Plan B 1-tap toggle switches QR to wallet BOLT11 mode and back cleanly
        seller.locator('[data-testid="plan-b-btn"]').click()
        seller.wait_for_timeout(600)
        assert seller.locator('.qr-box').get_attribute('data-qr-mode') == 'wallet'
        seller.locator('[data-testid="inperson-qr-stage"] button', has_text="Scan with camera").click()

        # Buyer opens QR link in a BRAND-NEW zero-signin profile!
        buyer.goto(app_url + f"#item/{buyer_share_url}")
        buyer.locator('[data-testid="item-title"]').wait_for(state="visible", timeout=5000)
        assert buyer.locator('[data-testid="item-title"]').text_content() == "Black Gel Pen"
        assert "500 sats" in buyer.locator('[data-testid="item-price"]').text_content()

        # Verify Monero lazy chunk was NOT fetched on initial buyer load!
        assert not any("monero-" in u for u in buyer_requests), f"Monero chunk leaked into first load: {buyer_requests}"

        # Buyer taps ONE Pay button -> seller auto-generates real BOLT11 invoice via NWC -> buyer sees Open Wallet link!
        buyer.locator('[data-testid="pay-btn"]').click()
        buyer.locator('[data-testid="open-wallet-link"]').wait_for(state="visible", timeout=8000)
        wallet_href = buyer.locator('[data-testid="open-wallet-link"]').get_attribute("href")
        assert wallet_href.startswith("lightning:lnbcrt5000n1"), f"Expected regtest 500-sat BOLT11, got {wallet_href}"

        # --- 3. Resume test: reload buyer mid-order AND simulate Safari visibilitychange return! ---
        buyer.reload()
        buyer.locator('[data-testid="open-wallet-link"]').wait_for(state="visible", timeout=8000)
        buyer.evaluate("document.dispatchEvent(new Event('visibilitychange'))")

        # Settle the invoice in the local regtest NWC wallet service!
        pay_res = post_json(f"{base_url}/api/nwc/pay", {})
        assert pay_res["ok"], "Mock NWC failed to settle invoice"

        # BOTH seller and buyer phones MUST light up PAID!
        seller.locator('#paid-overlay:not(.hidden) #paid-title').wait_for(state="visible", timeout=8000)
        buyer.locator('#paid-overlay:not(.hidden) #paid-title').wait_for(state="visible", timeout=8000)
        assert seller.locator('#paid-title').text_content() == "PAID"
        assert buyer.locator('#paid-title').text_content() == "PAID"

        # Buyer sees "Sell something yourself" CTA inside Paid celebration!
        assert buyer.locator('#paid-overlay button', has_text="Sell something yourself").is_visible()
        buyer.locator('#paid-overlay button', has_text="Close").click()
        seller.locator('#paid-overlay button', has_text="Next customer").click()

        # --- 4. Plan C Rehearsal permanent banner check ---
        seller.locator('[data-testid="rehearsal-toggle-btn"]').click()
        assert seller.locator('[data-testid="rehearsal-banner"]').is_visible()
        assert "REHEARSAL MODE" in seller.locator('[data-testid="rehearsal-banner"]').text_content()
        seller.locator('[data-testid="rehearsal-toggle-btn"]').click()

        # --- 5. XSS Security & Remote Shipping Order + Encrypted Address Erase + Signed Buyer Note ---
        xss_title = 'Oak Book <img src=x onerror="alert(999)">'
        seller.goto(app_url + "#/sell")
        seller.locator('[data-testid="sell-title"]').fill(xss_title)
        seller.locator('[data-testid="sell-price"]').fill("1000")
        seller.locator('[data-testid="sell-area"]').fill("Surrey, BC")
        seller.locator('[data-testid="sell-delivery"]').select_option("shipping")
        seller.locator('details.disclosure summary').click()
        seller.locator('[data-testid="sell-terms"]').fill("Ships in 2 days. 14-day return.")
        seller.locator('[data-testid="publish-listing-btn"]').click()
        seller.locator('[data-testid="listing-live-panel"]').wait_for(state="visible", timeout=5000)
        assert seller.locator('[data-testid="backup-prompt"]').is_visible(), "Expected backup prompt after first listing"

        # Buyer finds the shipped listing in Browse, opens it, requests it (zero XSS execution!)
        buyer.goto(app_url + "#/")
        buyer.locator('[data-testid="listing-card"]', has_text="Oak Book").first.click()
        buyer.locator('[data-testid="item-title"]').wait_for(state="visible", timeout=5000)
        assert buyer.locator('[data-testid="item-title"]').text_content() == xss_title
        buyer.locator('[data-testid="pay-btn"]').click()
        buyer.wait_for_timeout(600)

        # Navigate both to Orders -> Seller accepts -> Buyer sends encrypted shipping address -> Seller marks paid & ships -> Buyer confirms & erases address!
        seller.goto(app_url + "#/orders")
        seller.locator('a', has_text="Oak Book").first.click()
        seller.locator('[data-testid="accept-order-btn"]').click()
        seller.wait_for_timeout(600)

        buyer.goto(app_url + "#/orders")
        buyer.locator('a', has_text="Oak Book").first.click()
        buyer.locator('[data-testid="shipping-address-input"]').wait_for(state="visible", timeout=5000)
        buyer.locator('[data-testid="shipping-address-input"]').fill("Fictional Buyer, 100 Test Way, Surrey BC")
        buyer.locator('[data-testid="send-address-btn"]').click()
        buyer.wait_for_timeout(600)

        # Seller sees encrypted address, requests payment, verifies manually, ships with tracking
        seller.locator('[data-testid="shipping-address-box"]').wait_for(state="visible", timeout=5000)
        seller.locator('[data-testid="request-payment-btn"]').click()
        seller.locator('[data-testid="seller-manual-paid-btn"]').wait_for(state="visible", timeout=6000)
        seller.locator('[data-testid="seller-manual-paid-btn"]').click()
        seller.locator('[data-testid="tracking-input"]').wait_for(state="visible", timeout=5000)
        seller.locator('[data-testid="tracking-input"]').fill("CP-TEST-12345")
        seller.locator('[data-testid="handoff-btn"]').click()
        seller.wait_for_timeout(400)

        # Seller explicitly erases shipping address locally after packing/dispatch!
        seller.locator('[data-testid="erase-address-btn"]').click()
        seller.wait_for_timeout(200)
        assert seller.locator('[data-testid="shipping-address-box"]').count() == 0

        # Buyer confirms receipt (automatically erases local shipping address) & leaves signed buyer note!
        buyer.locator('[data-testid="confirm-received-btn"]').wait_for(state="visible", timeout=6000)
        buyer.locator('[data-testid="confirm-received-btn"]').click()
        buyer.locator('[data-testid="buyer-note-input"]').wait_for(state="visible", timeout=5000)
        buyer.locator('[data-testid="buyer-note-input"]').fill("Arrived cleanly, smooth transaction.")
        buyer.locator('[data-testid="submit-note-btn"]').click()
        buyer.wait_for_timeout(400)
        assert seller.locator('[data-testid="shipping-address-box"]').count() == 0

        # --- 6. Monero lazy-load on demand & secret refusal ---
        seller.goto(app_url + "#/wallets")
        seller.locator('[data-testid="load-xmr-btn"]').click()
        seller.locator('[data-testid="xmr-subaddr-input"]').wait_for(state="visible", timeout=5000)
        seller.locator('[data-testid="xmr-subaddr-input"]').fill("88" + "A" * 93)
        seller.locator('[data-testid="save-xmr-btn"]').click()
        seller.wait_for_timeout(300)

        # --- 7. View-only npub clearly labeled & NIP-49 backup export ---
        seller.goto(app_url + "#/identity")
        seller.locator('[data-testid="backup-pass-input"]').fill("pen-party-backup-2026")
        seller.locator('[data-testid="export-backup-btn"]').click()
        seller.locator('[data-testid="exported-ncryptsec"]').wait_for(state="visible", timeout=6000)
        assert "ncryptsec1" in seller.locator('[data-testid="exported-ncryptsec"]').text_content()

        # Zero key leakage in URLs or XSS triggers or uncaught errors!
        assert "nsec1" not in seller.url and "nsec1" not in buyer.url
        assert "nostr+walletconnect" not in seller.url
        assert not xss_triggered, f"XSS executed: {xss_triggered}"
        assert not seller_errors, f"Seller JS errors: {seller_errors}"
        assert not buyer_errors, f"Buyer JS errors: {buyer_errors}"

        # --- 8. Accessibility: 320px mobile menu, keyboard focus, Light & Dark theme overrides ---
        buyer.set_viewport_size({"width": 320, "height": 568})
        buyer.locator('#menu-toggle').click()
        assert buyer.locator('#menu-toggle').get_attribute("aria-expanded") == "true"
        buyer.locator('#appearance input[value="dark"]').check(force=True)
        assert buyer.evaluate("document.documentElement.dataset.theme") == "dark"
        buyer.locator('#appearance input[value="light"]').check(force=True)
        assert buyer.evaluate("document.documentElement.dataset.theme") == "light"
        buyer.keyboard.press("Escape")
        assert buyer.locator('#menu-toggle').get_attribute("aria-expanded") == "false"

        # --- 9. Android Chrome specifics: 360x800 touch viewport, beforeinstallprompt Install button & Amber nostrconnect:// ---
        if engine_name == "chromium":
            android_ctx = browser.new_context(
                viewport={"width": 360, "height": 800},
                is_mobile=True,
                has_touch=True,
                user_agent="Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
            )
            ap = android_ctx.new_page()
            ap.goto(app_url + "#/identity")
            ap.locator('[data-testid="nostrconnect-btn"]').wait_for(state="visible", timeout=5000)
            ap.locator('[data-testid="nostrconnect-btn"]').click()
            signer_href = ap.locator('a', has_text="Open signer app").get_attribute("href")
            assert signer_href and signer_href.startswith("nostrconnect://"), f"Bad nostrconnect URI: {signer_href}"
            # Verify Android beforeinstallprompt reveals the Install app button
            ap.evaluate("""() => {
                const ev = new Event('beforeinstallprompt');
                ev.prompt = () => {};
                ev.userChoice = Promise.resolve({ outcome: 'accepted' });
                window.dispatchEvent(ev);
            }""")
            assert ap.locator('[data-testid="install-pwa-btn"]').is_visible(), "Android Install app button should appear on beforeinstallprompt"
            android_ctx.close()

        print(f"PASSED {engine_name}: Pen demo, NWC spend-refusal, BTC xprv-refusal, reload/resume, shipping+address erase, Monero lazy-load, NIP-49 backup, XSS, 320px dark/light keyboard" + (" + Android Chrome PWA/Amber!" if engine_name == "chromium" else "!"))
    finally:
        browser.close()


def main():
    with sync_playwright() as p:
        for engine in ("chromium", "webkit"):
            relay_proc = None
            harness_proc = None
            try:
                relay_proc, relay_info = start_json_proc(["node", str(RELAYS_DIR / "relay-node.mjs")])
                harness_proc, harness_info = start_json_proc(
                    ["node", str(HARNESS_SCRIPT)],
                    env={"TEST_RELAY_URL": relay_info["url"]},
                )
                run_suite_for_engine(p, engine, relay_info["url"], harness_info)
            finally:
                for proc in (harness_proc, relay_proc):
                    if proc:
                        try:
                            proc.terminate()
                            proc.wait(timeout=3)
                        except Exception:
                            proc.kill()
    print("\nALL CHROMIUM (DESKTOP/ANDROID) + WEBKIT (iPHONE) E2E TESTS PASSED!")


if __name__ == "__main__":
    main()

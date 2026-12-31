<p align="center">
  <img alt="Litewarden" src="brand/readme/banner.svg" width="360">
</p>

<h1 align="center">Fast, lightweight password manager extension for Vaultwarden</h1>

<p align="center">
  <a href="https://chromewebstore.google.com/detail/ieaiaclmomgdnlelnfnhonjajpofjomn"><img alt="Chrome Web Store" src="https://img.shields.io/chrome-web-store/v/ieaiaclmomgdnlelnfnhonjajpofjomn?label=Chrome%20Web%20Store&color=1252A3"></a>
  <a href="https://github.com/Concept211/Litewarden/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/Concept211/Litewarden/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="License: GPL-3.0" src="https://img.shields.io/badge/license-GPL--3.0-1252A3"></a>
  <img alt="Manifest V3" src="https://img.shields.io/badge/Chrome-Manifest%20V3-1252A3">
  <img alt="Vaultwarden 1.35 and later" src="https://img.shields.io/badge/Vaultwarden-1.35%2B-1252A3">
  <a href="https://github.com/Concept211/Litewarden/issues"><img alt="Status: beta" src="https://img.shields.io/badge/status-beta-D97706"></a>
</p>

<p align="center">
  <a href="https://chromewebstore.google.com/detail/ieaiaclmomgdnlelnfnhonjajpofjomn"><b>Add to Chrome from the Chrome Web Store</b></a>
</p>

<p align="center">
  <img src="docs/img/hero.png" width="860" alt="Litewarden's popup listing the logins for the current site, next to its in-page menu on a sign-in form">
</p>

Litewarden is a free, open-source browser extension for people who run their own
[Vaultwarden](https://github.com/dani-garcia/vaultwarden) password server. It works in Chrome, Brave, Edge and other
Chromium browsers. It also works with Bitwarden servers.

It opens on the logins for the site you're on, fills with one key, and keeps its in-page menu away from the
page's own fields and buttons. Your vault stays end-to-end encrypted on your own server.

> [!NOTE]
> **Litewarden is in beta.** Expect some bugs. If something breaks, please
> [report it on GitHub](https://github.com/Concept211/Litewarden/issues/new/choose) with your browser, your
> Vaultwarden version and the site it happened on. Found a security problem? Please
> [report it privately](https://github.com/Concept211/Litewarden/security/advisories/new) instead.

Not affiliated with Bitwarden, Inc. or the Vaultwarden project.

## Why another Vaultwarden extension?

The official browser extension got slower and harder to use after its 2024 redesign, and some updates broke logins
on self-hosted servers. Litewarden is a smaller client that does the everyday things quickly:

- **Fast to open.** The popup is ready in about 100 ms with a 2,500-item vault.
- **One key to fill.** The logins for the current site are on top, and Enter fills the first one.
- **Out of the way.** The in-page menu opens only when you ask for it, and it never covers a form field, a
  show-password button or a submit button.

<p align="center">
  <img src="docs/img/demo.gif" width="720" alt="Clicking the Litewarden icon in a username field, picking a login, and signing in">
</p>

## Features

- **Popup**
  - Logins for the current site on top, one card each. Click or press Enter to fill.
  - Copy buttons for username, password and the live 2FA code on every card.
  - Search across names, usernames, websites, notes and folders, with the matches highlighted.
  - Your folders as a row of chips under the search box. One click shows just that folder, and the choice sticks.
  - Type buttons on the list's header (logins, cards, identities, notes) that combine with the folder: "Cards in
    Work" is two clicks.
  - A list of recently used items, or everything A to Z on a fresh install.
- **Autofill**
  - Reads `autocomplete` attributes first, then looks at labels and layout. Handles two-step logins (username page,
    then password page), forms in same-site iframes, shadow DOM and pages that rebuild their forms.
  - Fills only on sites a login is saved for, and asks before filling into a form embedded from another site.
  - Copies the login's 2FA code after filling, ready for the next page (you can turn this off).
- **In-page menu.** A small icon inside login fields opens a menu of matching logins. It picks a spot below, beside
  or above the field where it covers nothing. Esc or a click outside closes it.
  - Locked? Type your PIN right in the menu. If the site has one login, it fills the moment the PIN is right. The
    master password always goes in the toolbar popup.
- **Cards and addresses on forms.** Card and address fields on checkout and shipping pages get the icon too. Its menu
  lists your cards (brand, last four digits, expiry, expired ones last) or your identities, and one Enter fills the
  whole card or address: number, name, expiry in the shape the form wants, security code, street, city, state and
  country menus, ZIP, email and phone. Sign-up forms also get the birth date (one box, or month, day and year menus, in
  the order the form shows), gender, suffix and job title.
  - Card boxes inside a payment company's frames (Stripe, Braintree, Adyen) work too. Litewarden asks once per shop
    before filling them and remembers the answer.
- **Save and update prompts.** After you sign in with a new login or a changed password, a card next to the form
  offers to save it. "Never for this site" is one click.
- **Teach this site.** If a site's fields aren't found, point at them once and Litewarden remembers.
- **Unlock** with a 6-digit PIN or your master password. Auto-lock after 15 minutes idle and when the browser
  closes, each with its own setting.
- **2FA codes (TOTP)** built in, including Steam codes.
- **2FA setup in one click.** When a site shows its 2FA setup (a QR code or a key to type), a card offers to add
  the key to the site's login and types the current code into the page for you. The popup offers it too.
- **Every item type.** "+" makes a login, card, identity, secure note or wallet. Cards get a live card picture, the brand
  read from the number, and a warning for a mistyped number or an expired card. Identities show the usual fields,
  birth date and gender, with the rest one click away: job title, suffix, nationality, and the passport's and driver's
  license's country or state and expiry, with a warning when a passport has under 6 months left. Bitwarden has no slot
  for these, so they're saved as named custom fields ("Date of birth", "Passport expiry"), which the official apps show
  too. Custom fields (text, hidden, checkbox) can be edited on every item.
- **Crypto wallets.** A wallet keeps a public address, a private key and a seed phrase. It's saved as a secure note
  with labeled fields, so the official apps show it too, and notes you already keep that way show up as wallets.
  - The network (Ethereum, Hyperliquid, Base, Arbitrum, Bitcoin, Solana and ten more) is picked from the address or
    the wallet's name and shown with its logo. A 0x address works on many networks, so you can change it.
  - Your computer checks that a 0x private key belongs to the address and that the seed phrase's words are on the
    standard BIP39 list. Nothing is looked up online.
  - A plain note becomes a wallet with "Turn into a wallet" in its editor. An address, key or seed phrase written in
    the note moves to its own box when it's clear which is which.
  - The address is one click to copy, from the list or the wallet's page. The key and the phrase stay hidden behind
    your master password, and they're never filled into web pages.
- **Master password re-prompt.** Items with Bitwarden's "Master password re-prompt" on (new wallets have it on) ask
  for your master password, never the PIN, before Litewarden shows, copies or fills their secrets.
- **Share by secure link.** Send a message, a saved login, card, identity or note, or a file up to 100 MB, to anyone.
  Click the paper plane, paste or pick, and the link is on your clipboard. They open it in a browser with no account
  and no extension. It's encrypted in your browser, and the key stays in the part of the link browsers never send to a
  server.
  - Links last an hour, a day, 7 days or 30 days, and can close after one view or ask for a password.
  - Sharing a saved login, you tap which fields go. The 2FA secret starts off.
  - Your links list shows views and time left, and deleting one kills it at once.
  - It uses the Send feature of Bitwarden-compatible servers, so links show up in the official apps too. Your server
    needs to be reachable by the people you share with, over HTTPS.
- **Item view and editor** with a password generator, password history, website match types and the 2FA secret.
- **New passwords from the page.** On a create or confirm box, the in-page menu offers a new password in one click.
  It fills both boxes and fits the box's length limit, and the save card appears when you submit. If no card appears,
  the menu offers that password again on the same site.
- **Live sync** through your server's notifications hub, plus a sync timer and a sync button.
- **Pop-out window** that stays open, three popup sizes, and light and dark themes.
- **Keyboard first** (see below).

## Screenshots

<p align="center">
  <img src="docs/img/main-light.png" width="280" alt="The popup on a site with saved logins, light theme">
  <img src="docs/img/main-dark.png" width="280" alt="The same popup in the dark theme">
  <img src="docs/img/item-view-dark.png" width="280" alt="An item with its live 2FA code, dark theme">
</p>
<p align="center">
  <img src="docs/img/inpage-menu-light.png" width="420" alt="The in-page menu beside a login form, covering none of its fields">
  <img src="docs/img/inpage-save-light.png" width="420" alt="The save prompt next to a sign-in form after a new login">
</p>
<p align="center">
  <img src="docs/img/unlock-pin-light.png" width="280" alt="PIN unlock">
  <img src="docs/img/edit-light.png" width="280" alt="Editing a login with the password generator">
  <img src="docs/img/settings-home-dark.png" width="280" alt="Settings categories, dark theme">
</p>

## Supported servers

| Server | Status |
|---|---|
| Vaultwarden 1.37.4, 1.37.2, 1.36.0, 1.35.8 | Tested on every change: login (PBKDF2 and Argon2id), two-step login, sync, decrypt, fill, edit, live sync |
| Other Vaultwarden 1.35 and later | Expected to work |
| Vaultwarden older than 1.35 | Litewarden tells you the server is too old |
| Bitwarden cloud (US and EU) | Supported in the code, not tested against a real account yet |

## Install

Install Litewarden from the [Chrome Web Store](https://chromewebstore.google.com/detail/ieaiaclmomgdnlelnfnhonjajpofjomn). It works in Chrome, Brave, Edge and other Chromium browsers,
and it updates itself when a new version comes out.

Then click the Litewarden icon in the toolbar, enter the address you use for your web vault, and sign in.

### Build from source

To run your own build instead, you need Node.js 22 or later.

```sh
git clone https://github.com/Concept211/Litewarden.git
cd Litewarden
npm ci
npm run build
```

Then in Chrome (or Brave, or Edge):

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and pick the `.output/chrome-mv3` folder.
3. Click the Litewarden icon, enter the address you use for your web vault, and sign in.

A build loaded this way doesn't update itself. Pull and rebuild to get new versions.

## Keyboard shortcuts

| Where | Keys | What it does |
|---|---|---|
| Anywhere in Chrome | Ctrl+Shift+L | Open Litewarden with search ready |
| In a login, card or address field | Alt+Shift+L | Open the in-page menu |
| In a login, card or address field | Right-click, Fill with Litewarden | Open the in-page menu |
| On a checkout page or payment field | Right-click, Fill with a saved card… | Choose a card to fill. You can also open a card in the toolbar popup and click **Fill card on**. |
| Any page, or the toolbar button | Right-click, Show Litewarden icons in fields | Hide or show the field icons (handy for screenshots) |
| In-page menu, locked | the 6 PIN digits | Unlock (and fill, when the site has one login) |
| In-page menu, locked without a PIN | Enter | Open the popup to unlock |
| Popup | type | Search |
| Popup | ↑ ↓, Enter | Move, fill the selected login |
| Popup | Alt+← Alt+→ | Previous or next folder |
| Popup | Alt+1 to Alt+5 | Show only logins, cards, identities, notes or wallets (again for every type) |
| Popup | Alt+N | New item: then L, C, I, N or W |
| Popup | Alt+S | Shared links |
| Popup | Alt+U, Alt+P, Alt+T | Copy username, password, 2FA code |
| Popup | Alt+E | Open the item |
| Popup | Esc | Clear the search, then close |
| Popup | ? | Show all shortcuts |
| Item | Alt+R, Ctrl+S, Esc | Show or hide the password, save, back |
| New link | Ctrl+Enter, Esc | Create and copy the link, close |

Change the two Chrome-wide shortcuts at `chrome://extensions/shortcuts`.

## Security and privacy

- **End-to-end encrypted**, the same way as the official clients. Your server only sees ciphertext.
- **Nothing decrypted touches the disk** by default. The unlocked key and the search index stay in the browser's
  session memory and are dropped when the browser closes.
- **Quiet while locked.** Signing in to a site you've already saved doesn't bring up a save card, even when Litewarden is
  locked. It checks one-way fingerprints kept in memory, not a readable list. If the password changed, it asks after
  you unlock.
- **Your server only.** No telemetry, no analytics, no outside services. Even site icons come from your own server.
- **No remote code.** Everything ships in the package, under a strict content security policy.
- **Clipboard** copies are cleared after 30 seconds (you can change this), unless you've copied something newer.
- **Weak server settings** get a warning. Litewarden refuses to sign in when the key derivation settings are far too
  low to be safe.

**There has been no paid security audit.** [THREAT_MODEL.md](THREAT_MODEL.md) explains what Litewarden protects,
against whom, and where the limits are. Reviews are very welcome; please send security problems through
[private reporting](https://github.com/Concept211/Litewarden/security/advisories/new). The
[privacy policy](https://concept211.github.io/Litewarden/privacy) is one page.

## FAQ

**Does it work with Bitwarden?** Yes. It talks to Bitwarden-compatible servers: self-hosted Vaultwarden, and
Bitwarden's own US and EU cloud. Vaultwarden is what it's tested against every day.

**Is it free?** Yes. GPL-3.0, no ads, no account with us, no paid tier.

**Where are my passwords stored?** On your server, encrypted. The extension keeps an encrypted copy for speed and
decrypts single items only when you open or fill them.

**Which browsers?** Chrome, Brave, Edge and other Chromium browsers. Firefox isn't supported yet.

**Passkeys, cards and identities?** Cards, identities, secure notes, crypto wallets and custom fields can be created
and edited in the popup, and the menu in a card or address field fills cards and addresses into checkout and
shipping forms. SSH keys aren't supported yet.

Turn on **Settings → Autofill → Offer passkeys** to save website passkeys on new or existing logins.
Reload any open sites after changing this setting. Approve each request in the separate Litewarden
window after checking the site shown there.
For sites that offer passkeys in a username field, open the field menu and pick **Use a passkey**.
Choose **Use browser instead** for a phone, hardware key or another provider. Litewarden handles ES256
passkeys on secure top-level pages; unsupported requests go to the browser. This doesn't change how you
sign in to Vaultwarden itself.

**Where do the coin logos come from?** They're the network logos from [web3icons](https://github.com/0xa3k5/web3icons)
(MIT license), bundled with the extension, so showing them never contacts anyone. The logos belong to their
projects.

**Is typing my PIN on a web page safe?** The menu is Litewarden's own page in a frame: the site can't read what you
type there or type into it. The remaining risk is a site drawing a fake "locked" menu to collect your PIN, which is
useless without the encrypted key stored in your browser. After 5 wrong PINs the PIN turns off. If you'd rather keep
the PIN in the toolbar popup, turn off "Type the PIN in the page's menu" in Settings, Security.

**Can I use it next to the official extension?** Yes, but turn off autofill in one of them so you don't get two
menus in every login field.

## Development

```sh
npm ci
npm run typecheck        # TypeScript, strict
npm test                 # unit tests (crypto vectors, TOTP, URL matching, search, placement)
npm run build            # the extension, in .output/chrome-mv3
```

The live, end-to-end and soak tests run against throwaway Vaultwarden servers, never a real vault.

- **Windows:** `npm run testserver:start` starts the four versions from `_testserver/<version>/` on ports 8301 to
  8304 (Windows builds from `nextyancc/Vaultwarden-Windows-Binary`; see `scripts/testserver/`).
- **Anywhere with Docker:** run the official `vaultwarden/server` images and point the tests at them with
  `LW_SERVER_<version>` variables, for example `LW_SERVER_1_37_4=http://127.0.0.1:8301`. The CI workflow in
  `.github/workflows/ci.yml` does this.

```sh
npm run testserver:seed                         # 2,000-item test accounts
npm run test:live                               # protocol suite on every running server
E2E_VERSIONS=1.37.4 npm run e2e                 # Playwright, the built extension in Chromium
npm run soak -- --minutes 30                    # memory soak
```

The soak test writes `_testserver/soak/<run>/samples.csv` and `summary.json`: service worker, popup and page heap
after garbage collection, plus total browser memory, over time.

## Made by Concept211

Litewarden is built and maintained by [Concept211](https://concept211.com), a small software and design studio.
Other things we make:

- [Gnuke](https://getgnuke.com): get the junk out of your Gmail. One click unsubscribes from a sender and trashes
  everything they ever sent you, with Undo for 30 days.
- [ClaudeView](https://github.com/Concept211/ClaudeView): a free native Windows app for Claude Code, with chat,
  files and git in one window.
- [CarSnipe](https://carsnipe.com): instant Telegram alerts for new car listings on Facebook Marketplace.
- [ConceptSEO](https://seo.concept211.com): weekly SEO audits and AI-search readiness reports.

If Litewarden saves you time, a star on GitHub helps other Vaultwarden users find it.

## License

[GPL-3.0](LICENSE). Litewarden is an independent project. It is not affiliated with, endorsed by or sponsored by
Bitwarden, Inc. or the Vaultwarden project. "Bitwarden" is a trademark of Bitwarden, Inc.; it's used here only to
say which servers Litewarden works with.

# Prism — Design Screens (Liquid Glass + Spatial UI)

This folder holds the visual design concepts for **Prism**, the real-time collaborative document editor in this repository. Every screen is provided in two forms:

| File | Purpose |
| --- | --- |
| `screen.png` | Rendered screenshot (1440×1024 desktop; 390×884 mobile) |
| `code.html` | Self-contained HTML/Tailwind prototype — open it directly in a browser to inspect spacing, colors and layering |

The direction is **Liquid Glass + Spatial UI**: translucent, specular-edged glass panels floating at distinct depths over a deep ambient light field, with the document itself resting at the front as a single warm sheet of paper.

---

## Screen index

| Screen | Folder | Size | Summary |
| --- | --- | --- | --- |
| Auth | [`prism_auth`](prism_auth/) | 1440×1024 | Split sign-in / create-account card + floating workspace preview |
| Documents dashboard | [`prism_documents_dashboard`](prism_documents_dashboard/) | 1440×1024 | Spatial library of glass document cards with roles and collaborators |
| Editor | [`prism_editor`](prism_editor/) | 1440×1024 | Warm paper document between floating toolbars, live carets and status |
| Share panel | [`prism_share_panel`](prism_share_panel/) | 1440×1024 | Permissions sheet: invite row, role chips, owner/viewer modes |
| Version history | [`prism_version_history`](prism_version_history/) | 1440×1024 | Snapshot timeline with depth, focus preview and restore |
| Mobile editor | [`prism_mobile_editor`](prism_mobile_editor/) | 390×884 | Edge-to-edge paper canvas with glass top pill and bottom dock |

---

## 1. Auth — "Write together in light."

![Prism auth screen](prism_auth/screen.png)

- **Layout:** two-column canvas. Left: floating glass card with brand mark, editorial headline (*Write together in light.*), Log in / Create account segmented control, email + password fields, primary pill button and reassurance bullets (end-to-end encrypted sync, offline-first). Right: a floating workspace preview with live-sync chips, presence avatars and a miniature document card.
- **Depth:** the ambient background moves from midnight `#06070F` through indigo with cyan/violet orbs bleeding softly behind the glass. Glass edges carry a thin white specular rim on their top-left arc.
- **Tone:** calm, premium, high contrast; the only bright surface is the paper preview on the right.

## 2. Documents dashboard — "Your spatial library"

![Prism documents dashboard](prism_documents_dashboard/screen.png)

- **Top bar:** glass navigation rail with the Prism mark, workspace switcher, a pill search field, a glass "Create" button and the signed-in user chip with sign-out.
- **Content:** page header with title and filter tabs (`All`, `Owned`, `Shared`, `Offline`), followed by a responsive grid of glass document cards. Each card shows title, last-updated time, a one-line description, collaborator avatar stack, version badge and role badge (`Owner`, `Editor`, `Viewer`).
- **Details:** cards lift slightly on hover with a brighter rim; ambient light orbs behind the grid refract through the cards so no two cards look flat or identical.

## 3. Editor — the sheet of paper in space

![Prism editor](prism_editor/screen.png)

- **Paper first:** the document is a warm off-white sheet (`#F7F6F2`) with editorial serif headings (Fraunces) and a clean sans body (Inter). It is the only opaque, fully bright surface on screen — everything else is glass.
- **Top glass bar:** back navigation, document title, save state (*Saved*), connection status pill (*Connected* with breathing dot), collaborator avatar stack and an explicit *Offline* toggle.
- **Left formatting rail:** a vertical glass dock with circular icon buttons (bold, italic, heading, list, quote, code); the active tool glows with the cyan accent.
- **Bottom floating bar:** History and Share pill actions plus a subtle word-count/status chip.
- **Live presence:** colored carets and small glass name tags (Maya in cyan, Leo in coral, Priya in violet) sit inside the text with soft glows and translucent name chips, so collaboration feels present without obscuring the writing.
- **Background:** deep indigo ambience with slow cyan/violet light forms and subtle grain.

## 4. Share panel — access & permissions

![Prism share panel](prism_share_panel/screen.png)

- **Sheet:** a frosted glass side panel floating above the editor with a dimmed, blurred backdrop and a close control.
- **Controls:** mode switch between *Owner controls* and *Viewer preview*, invite row (email input, `Editor` / `Viewer` role selector, `Add` pill button) and a helper line about visibility.
- **People list:** collaborator rows with avatar, name, email, role chip and remove action. The owner row is marked **You** and cannot be removed; editors and viewers display their role and can be removed by the owner.
- **Viewer preview:** replaces the invite form with a read-only note ("You have Viewer access…") while keeping the member list visible.

## 5. Version history — a spatial timeline

![Prism version history](prism_version_history/screen.png)

- **Timeline sheet:** a right-side glass drawer with a focused snapshot preview on the left of the sheet and a vertical luminous timeline of versions (`v4` → `v1`) on the right.
- **Depth ordering:** the selected snapshot lifts forward with a brighter rim and soft glow; older versions recede slightly in scale and brightness. Each row shows version, relative time, change summary, author avatar and a **Restore** button.
- **Preview:** the focused version renders its document content in a paper preview card, so users can compare before restoring.
- **Footer:** auto-snapshot cadence and total snapshot count ("Auto-snapshots every 15 min · 4 snapshots").

## 6. Mobile editor

<img src="prism_mobile_editor/screen.png" alt="Prism mobile editor" width="340" />

- **Canvas:** the paper sheet runs full-bleed on a 390×884 viewport, with safe-area padding and readable editorial type.
- **Top pill:** condensed glass bar with back navigation, truncated title, presence avatars and save/status chip.
- **Bottom dock:** floating glass pill with formatting, History and Share actions; touch targets are large, rounded and separated by generous spacing.
- **Presence:** carets and compact name tags remain legible on small screens without crowding the text column.

---

## Design tokens

### Color

| Token | Value | Usage |
| --- | --- | --- |
| `--space-900` | `#06070F` | Deepest background base |
| `--space-800` | `#0B0E24` | Indigo mid background |
| `--glass-fill` | `rgba(255,255,255,0.06–0.14)` + backdrop blur | All glass surfaces |
| `--glass-rim` | `rgba(255,255,255,0.25–0.40)` | 1px specular borders and inner highlights |
| `--accent-cyan` | `#6EE7FF` | Primary luminous accent, focus, active tools |
| `--accent-blue` | `#4F7CFF` | Gradient partner for primary actions |
| `--accent-violet` | `#A78BFA` | Ambient glow, secondary highlights |
| `--accent-coral` | `#FF8A6B` | Presence tag, warm counterpoint |
| `--paper` | `#F7F6F2` | Document sheet |
| `--ink` | `#16181D` | Document text |
| `--ink-muted` | `#5B6068` | Secondary text on paper |

### Typography

| Role | Family | Notes |
| --- | --- | --- |
| Editorial display | **Fraunces** (500–600, optical size 9–144) | Auth headline, document H1, preview titles |
| Interface & body | **Inter** (400–600) | UI labels, buttons, document body |
| Code & metadata | **JetBrains Mono** (500) | Version labels, micro-metadata |
| Icons | Material Symbols Outlined (weight 300) | Thin, rounded, luminous white strokes on glass |

### Surface & shape

- Panel radius `24–32px`; inputs and buttons are full pills; icon buttons are circular glass discs.
- Three elevation tiers: background ambience → glass chrome (toolbars, sheets, cards) → paper/document (front).
- Shadows are soft, wide and tinted (violet/cyan), never hard black drop shadows.
- Specular rim light sits on the top edge of glass; an inner shadow at the bottom gives panels thickness.
- Hover: lift 2–4px, brighten the rim, deepen the tinted shadow. Drawers enter with a soft spring and backdrop blur.

### Accessibility

- Body text on glass stays at white 85–95% opacity; muted text never drops below readable contrast.
- Role is never communicated by color alone — badges always include a text label.
- Focus states use the cyan accent ring on both glass and paper surfaces.

---

## Using the prototypes

`code.html` files reference Tailwind via CDN and Google Fonts (Fraunces, Inter, JetBrains Mono, Material Symbols) for convenience. Open them directly in a modern browser, or copy the markup and tokens into the production React client under `apps/web`.

| Production area | Relevant prototype |
| --- | --- |
| `apps/web/src/components/AuthPage.tsx` | `prism_auth/code.html` |
| `apps/web/src/components/DocumentsPage.tsx` | `prism_documents_dashboard/code.html` |
| `apps/web/src/components/DocumentEditor.tsx` | `prism_editor/code.html`, `prism_mobile_editor/code.html` |
| `apps/web/src/components/SharePanel.tsx` | `prism_share_panel/code.html` |
| `apps/web/src/components/HistoryDrawer.tsx` | `prism_version_history/code.html` |
| `apps/web/src/styles.css` | Tokens and glass surface utilities from all screens |

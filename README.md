# homebridge-powerview-gen1-gen2

[![verified-by-homebridge](https://img.shields.io/badge/homebridge-verified-blueviolet?color=%23491F59&style=flat)](https://github.com/homebridge/homebridge/wiki/Verified-Plugins)
[![npm](https://img.shields.io/npm/v/homebridge-powerview-gen1-gen2.svg)](https://www.npmjs.com/package/homebridge-powerview-gen1-gen2)
[![npm](https://img.shields.io/npm/dt/homebridge-powerview-gen1-gen2.svg)](https://www.npmjs.com/package/homebridge-powerview-gen1-gen2)

[Hunter Douglas PowerView](https://www.hunterdouglas.com/operating-systems/motorized/powerview-motorization) shades in HomeKit, for **Generation 1 and 2 hubs**.

- **PowerView scenes appear as HomeKit switches**, so a group of shades moves together instead of one at a time.
- **Your shades stay asleep overnight.** By default, no battery poll or asking shades at startup wakes the motors between 21:00 and 08:00.

Homebridge 1.8+ and 2.x, Node.js 22, 24 or 26. Generation 3 gateways are not supported.

**Tested on Gen 1 and Gen 2 hubs.** See [Tested on](#tested-on).

> **Credits.** This is a fork of [squircle12/homebridge-powerview-3](https://github.com/squircle12/homebridge-powerview-3), itself a TypeScript rewrite of [owenselles/homebridge-powerview-2](https://github.com/owenselles/homebridge-powerview-2), originally by [Scott James Remnant](https://github.com/keybuk). The full upstream commit history is preserved in this repository. This fork adds scene support, and fixes to hub request serialisation, position reporting, battery scaling, shade capability detection, accessory removal, and input handling. See [What this fork changes](#what-this-fork-changes).

## Requirements

- [Homebridge](https://github.com/homebridge/homebridge) **1.8.0** or **2.0.0**
- Node.js **22**, **24** or **26**

## Tested on

Every release is unit tested. These real hubs and shades were used as well:

| Hub | Firmware | Tested |
|---|---|---|
| Gen 1, PowerView Hub | build 827 | Releases up to 5.2.1. Stop: confirmed the hub ignores it, so it stays off |
| Gen 2, PV Hub2.0 | build 1056, radio 2.0.2610 | 5.3.0: setup, positions, scene switches listed, moves, stop, Stop Shades. 5.4.0 pre-releases: Signal, hub light (kept through a power cut) |

Shades: five standard bottom-up shades (capabilities 0) on shade firmware 1.5.1771 and 2.2.2754.
Other shade types (vanes, top-down/bottom-up) are covered by unit tests only.

## Supported shades

- Roller shades
- Horizontal vane shades (e.g. Silhouette, Pirouette) — position plus tilt in Details
- Vertical vane shades (e.g. Luminette) — position plus tilt in Details
- Top-down/bottom-up shades (e.g. Duette) — two Window Covering services per shade

Shades work in HomeKit scenes and automations.

## Installation

1. Install and set up [Homebridge](https://github.com/homebridge/homebridge).
2. Install the plugin (Homebridge UI **Plugins** tab, or CLI):

```bash
npm install -g homebridge-powerview-gen1-gen2
```

3. Add the **PowerView** platform via the plugin **Settings** button in the Homebridge UI, or add a platform block to `config.json`:

```json
"platforms": [
  {
    "platform": "PowerView",
    "name": "PowerView"
  }
]
```

The hub is contacted at `powerview-hub.local` by default.

## Configuration

<img src="https://raw.githubusercontent.com/sunnierseattle/homebridge-powerview-gen1-gen2/main/assets/screenshots/settings.png" alt="The Settings tab: name and hub address, then collapsible sections for Positions, Moving and stopping, Scenes, Battery and Advanced" width="600">

| Option | Description | Default |
|--------|-------------|---------|
| `name` | Platform name in Homebridge | `PowerView` |
| `host` | Hub hostname or IP, with an optional port. Blank uses the default | `powerview-hub.local` |
| `pollShadesForUpdate` | Ask hub every 30 seconds for any position changes it has stored. Never wakes a motor | `false` |
| `syncPositionsOnStart` | Ask shades at startup that the hub has no position for. Wakes those motors | `true` |
| `healSweepIntervalMinutes` | Ask shades on this schedule (at least 30 minutes), one at a time, skipping quiet hours. `0` is off. Wakes motors | `0` |
| `verifyAfterMove` | Ask shades after a move where each one ended up, to catch a motor that stopped short. Wakes the motor, even during quiet hours | `false` |
| `verifyDelayMs` | Wait this long after the last command before asking (5000 to 300000) | `30000` |
| `healSweepGapMs` | Pause between background radio requests, including startup sync, verification and battery checks | `4000` |
| `refreshShades` | Ask shades instead of hub on every HomeKit read. HomeKit gets the last known position at once and the shade's answer as an update. Wakes the motor even during quiet hours; HomeKit reads wake each shade at most every 10 seconds | `false` |
| `quietHours` | Hours when the plugin won't ask shades at startup or on schedule, so an unattended restart cannot wake shades overnight. Still allowed: asking after a move, asking on every HomeKit read, the battery poll, checks after a stop, Shade tools checks, and reads of a shade with no known position. Set `enabled` to `false` (the form's Quiet hours checkbox) to turn it off | `21:00`–`08:00`, on |
| `reportTravel` | Show opening/closing and an estimated position while a shade moves, instead of the target at once | `false` |
| `setPositionDebounceMs` | Wait this long after the last slider value before moving the shade, so a drag sends one move (max 5000). Every command waits, including taps, Siri and automations. `1500` is a good start | `0` |
| `stopCommand` | Add stop (HomeKit Hold Position) to each shade. `auto` offers it on Gen 2 hubs, which halt the shade, and not on Gen 1 hubs, which ignore it. `on` or `off` overrides | `auto` |
| `stopSwitch` | Add a Stop Shades switch that stops every shade at once. Works in the Home app and with Siri, which do not offer Hold. Only where stop is on | `false` |
| `stopBeforeRetarget` | Stop a moving shade and let it settle before sending it a different target. Only where stop is on | `false` |
| `exposeScenes` | Show PowerView scenes as switches in the Home app | `true` |
| `excludeScenes` | Scene names (case-insensitive) or hub IDs to keep out of HomeKit | `[]` |
| `sceneNamePrefix` | Text put in front of new scene switch names, such as `Scene: ` | `""` |
| `batteryPolling` | Force a fresh battery reading daily. Wakes the shade motor, even during quiet hours | `false` |
| `batteryPollAt` | Local time for the battery poll, `HH:MM` | `14:00` |
| `strictErrors` | Report read errors and wait for hub replies to movements and scenes | `false` |
| `requestIntervalMs` | Delay between hub requests. Raise it if your hub struggles under load | `100` |
| `forceRollerShades` | Shade IDs to treat as roller | `[]` |
| `forceTopBottomShades` | Shade IDs to treat as top/bottom | `[]` |
| `forceHorizontalShades` | Shade IDs to treat as horizontal vane | `[]` |
| `forceVerticalShades` | Shade IDs to treat as vertical vane | `[]` |

The settings form groups these as Positions, Moving and stopping, Scenes, Battery and Advanced.

Example with host and polling:

```json
{
  "platform": "PowerView",
  "name": "PowerView",
  "host": "192.168.1.50",
  "pollShadesForUpdate": true
}
```

### Catching moves HomeKit never heard about

A shade moved with a physical remote or the PowerView app tells HomeKit nothing, and the hub
forgets positions about an hour after a move, so the Home app can show a stale position
indefinitely. `pollShadesForUpdate` only asks hub, so it cannot see these.

Set `healSweepIntervalMinutes` (for example `720`, twice a day) to ask shades on that schedule,
one at a time with `healSweepGapMs` between them. This is skipped during `quietHours`, and each
shade that turns out to be somewhere else is logged and corrected. Asking shades wakes their
motors, which is why it is off by default.

### How HomeKit acknowledges commands

By default, HomeKit receives a response as soon as the plugin accepts a valid move or scene.
A scene switch resets immediately. The hub still processes commands in order, one at a time.
The response means the plugin accepted the command. The motor may still be waiting to move.
If a move fails, the plugin logs the error and restores the target to the last displayed position
unless a newer command took over. Scene failures are logged.

Enable `strictErrors` to wait for the hub's reply and report failures directly to HomeKit.
This includes waiting for the slider delay if configured. Several simultaneous commands may
exceed HomeKit's timeout. Neither mode can confirm physical arrival from a command reply.

### Checking that a shade arrived

The tile shows the position you asked for, and nothing notices if the motor stops short: a stall,
an obstruction or a burst of commands leaves the Home app showing a position the shade never
reached until something refreshes it, and automations act on that.

Set `verifyAfterMove` to `true` to ask shades where they ended up once a move should be over
(`verifyDelayMs`, 30 seconds by default; raise it if you have large or heavy shades). A burst of
commands to one shade is checked once, after the last. Scene moves are checked too, one shade at a
time. Verification, scheduled checks, startup sync, background position reads over radio and battery
polls share one queue, spaced by `healSweepGapMs`. Verification goes ahead of waiting maintenance
reads. Direct commands and stop confirmation bypass this pause. Each
check is logged as `Asking shades after a move: checking shade 1342`, and a shade that ended up
elsewhere as `Asking shades after a move: shade 1342 was {...}, now {...}` and is shown where it
really is. The read wakes the motor shortly after it stopped, which is why it is off by default.
It runs during quiet hours too, since it follows a move someone just made.

### Reporting position while a shade moves

By default a shade reports the position you asked for as soon as you tap it, so the tile responds
immediately. The hub's reply only echoes the command, so for the few seconds the motor is running
HomeKit is ahead of the shade — and if a shade fails to move at all, nothing notices until it is
refreshed.

Set `reportTravel` to `true` to show opening/closing and a position estimated from the shade's
travel time while it moves. Truer, but the number does not change for several seconds after a
tap, which reads as unresponsive.

### Stopping a moving shade

Gen 2 hubs can stop a moving shade; Gen 1 hubs accept the stop command and ignore it. `stopCommand`
is `auto` by default, which follows the hub's generation from its firmware: on for Gen 2 (tested
on build 1056), off for Gen 1 (build 827) and off when the generation is unknown.

**Apple's Home app and Siri cannot stop a shade through HomeKit's stop control (Hold Position).**
The Home app shows no stop button, and Siri answers that the shade "can't do that". Set
`stopSwitch` to `true` to add a **Stop Shades** switch instead: it shows in the Home app, works with
Siri ("turn on Stop Shades") and in automations, and turns itself back off. It stops every shade at
once, with one command per PowerView group, so they halt together rather than one after another.
Hold stays on each shade for apps that do show it.

**After a stop**, the plugin ignores the old target echoed by the hub and waits two seconds
before checking the motor. Stop Shades checks shades with pending moves or commands in the
last 45 seconds first, including scene moves. Every shade still receives a stop and a radio check.

An idle roller needs just one successful first reading if it matches a known hub or radio
position to the nearest percent. This saves radio traffic, but a single reading can miss motion
started by a remote. A changed position, a missed reply, an unknown position or a more complex
shade requires two readings. Individual Hold commands always use the full check.

If the two readings disagree, the plugin sends one more stop and checks again. If the shade
still appears to be moving or fails to answer twice, the plugin checks again after 45 seconds.
A newer move cancels the old check.

### Re-targeting a moving shade

A different target sent while a shade is still travelling redirects the motor mid-move, which
happens with repeated remote presses or a slider dragged back and forth. On a Gen 2 hub (build
1056) that went wrong in 3 of 12 trials: a shade sent back to 20% ended fully closed, another
ignored the new target and finished opening, and after a burst of presses one shade lost track of
where it was. It reported closed while wide open, and only a calibrate fixed it. The hub answered
every command normally, so nothing in Homebridge could tell.

Set `stopBeforeRetarget` to `true` to send a stop first, wait 2 seconds, and then send the new
target. In the same trials that ended in the right place 11 times out of 11. Further commands that
arrive during the wait are folded in, so only the last one is sent. Idle shades are sent their
target at once, as before, and a re-target costs about 4 seconds more. The stop is skipped when
another rail of the same shade is still moving, because a stop halts the whole shade. It only
applies where stop is on (see `stopCommand`), since a Gen 1 hub ignores stop. A stop you send
yourself during the wait wins: the waiting target is dropped.

### Scenes

PowerView **scenes** are exposed as HomeKit switches, one per scene defined in the PowerView app.
Tapping one activates the scene and the switch resets itself — a scene is a button, not a state.

Scenes are the only way to move a group of shades **together**. The hub carries out a scene
itself, so every motor receives its command at once, the same way a physical remote does. Setting
five shades individually sends five separate commands, and they visibly stagger by about a second
end to end — that is the hub's design, not something a plugin can tune away.

Nothing appears in HomeKit until you create scenes in the PowerView app. Set `exposeScenes` to
`false` to hide them all, or list individual scenes in `excludeScenes` to hide only those, such
as scenes that exist for a physical remote. Use the name the PowerView app shows or the scene's
hub ID from the log. A scene that is already in HomeKit is removed on the next restart. An entry
that matches no scene, such as a typo or a scene since renamed in the app, is logged as a warning.

### Battery

Battery percentage appears in the Home app through a linked Battery service on each shade.
Levels ride along on ordinary hub reads.

The **battery poll is off by default**, deliberately. Forcing a fresh reading is a radio
round-trip that wakes the shade motor — audible, and it nudges the shade. The hub refreshes
battery on its own schedule anyway. Enable `batteryPolling` to force a daily reading at
`batteryPollAt`. The poll runs during quiet hours too, so pick a daytime time.

### Shade tools

The plugin's settings page in the Homebridge UI has two tabs: **Settings**, the normal settings
form, and **Shade tools**. Shade tools covers the jobs that otherwise need the PowerView app:

<img src="https://raw.githubusercontent.com/sunnierseattle/homebridge-powerview-gen1-gen2/main/assets/screenshots/shade-tools.png" alt="The Shade tools tab: a Hub card with the status light control, a table of shades with position, battery and Position, Signal, Jog and Calibrate buttons, and the scenes on the hub" width="600">

- **Position** asks a shade over radio where it really is, which tells you whether its radio
  answers and whether the Home app's position is real. It wakes the motor briefly.
- **Signal** asks a shade how well it hears the hub and shows the reading in dBm. Closer to zero
  is stronger; a shade that doesn't answer shows **No answer**. It takes about 6 seconds and
  doesn't move the shade. Gen 2 hubs only: a Gen 1 hub ignores the request, so every shade shows
  No answer.
- **Jog** wiggles a shade to prove its radio and motor respond.
- **Calibrate** runs a shade fully up and down to relearn its limits, as the PowerView app does.
  Use it when a shade stops short or reports a position it never reached. It takes one to two
  minutes, asks for a second click to confirm, and reads the shade's position again when it
  finishes.

The **Battery** column shows the charge as a percentage, **Low** in red when the hub reports a low
battery, and **Plugged in** for shades on a Hunter Douglas power supply.
- **Scenes on the hub** shows where each scene sends each shade, and highlights rail positions
  that are not exactly open or closed.
- **Status light**, in the **Hub** card, turns the hub's LED off, or on at a brightness from 1 to
  100%. The PowerView app has no setting for it. The hub keeps the setting through restarts and
  power cuts. Tested on a Gen 2 hub; the control only appears when the hub reports a light
  setting.

The page talks to the hub from the Homebridge UI's own process, at the `host` in this plugin's
saved config, using the same request handling as the plugin. Nothing runs unless you press a
button.

### Hub resilience

- Every hub request is serialised, including reading the response body. Legacy hubs answer one
  request at a time and return truncated JSON when calls overlap.
- Requests time out after 15 seconds and a dropped connection is retried, so a command is not
  silently lost. Hub-busy responses (HTTP 423) are retried too.
- When the hub is unreachable or a refresh times out, HomeKit reads return the **last known
  position** unless `strictErrors` is enabled.
- If the hub is offline at launch, the plugin retries after 5 seconds and doubles the delay up to
  5 minutes. With polling enabled, shade discovery keeps its usual 30-second cadence. Transient
  scene discovery failures get three extra attempts after 30, 60 and 120 seconds.
- A shade or scene must be missing from three valid, nonempty lists before removal. Without
  regular polling, a missing accessory triggers confirmation reads 30 seconds apart. Explicitly
  excluded scenes are removed immediately when seen. An empty list alone never removes anything.
- Debug logs show each request's attempt number and queue depth. Position logs identify the
  source for each rail or vane. A commanded or estimated position can differ from a position
  confirmed by a radio read.

### Unknown shade types

If the hub reports an unknown shade type, the log may show:

```
Shade 12345 has undocumented type 66; treating as roller. Override with forceRollerShades /
forceTopBottomShades / forceHorizontalShades / forceVerticalShades if that is wrong.
```

Please [open an issue](https://github.com/sunnierseattle/homebridge-powerview-gen1-gen2/issues) with the shade model. You can override detection with the `force*` arrays above.

## What this fork changes

All of the following are fixes to behaviour inherited from upstream, made against a real
Generation 1 hub (firmware build 827).

**It stops waking your shades.** Battery polling ran every six hours with no way to turn it off.
Forcing a battery reading is a radio round-trip that spins the motor — measured at 3.7s against
0.08s for a cached read — so on a six-hour cycle one poll always landed overnight whatever time
Homebridge started. It is now off by default, opt-in, once a day at a time you choose. The
plugin does not ask shades at startup during configurable quiet hours, so an unattended restart at
03:00 cannot wake five motors.

**It stops the Home app reporting the wrong position.** Positions persist across restarts, so a
cold start no longer reports every shade as fully closed until the first refresh lands. Reads are
answered from the last known position and refreshed behind the answer, instead of blocking
HomeKit on a hub round-trip until it gave up.

**It will not destroy your accessories.** A shade missing from a single hub response used to be
unregistered from HomeKit, taking its room and any automations with it. Hubs under load do return
short lists. A shade must now be absent from several consecutive responses before it is removed.

**It drives more shade types correctly.** Shade behaviour is resolved from the capabilities the
hub reports, falling back to the documented 26-type table. The upstream list knew six types, so
twenty fell through to "assume roller" — wrong for seventeen of them. Types this plugin cannot yet
drive correctly say so once per shade rather than reporting a confident wrong position.

**Battery percentages are real numbers.** `batteryStrength` is pack voltage in tenths, not a
percentage. Any reading above 100 previously collapsed into one of four buckets, so a pack at 67%
and one at 98% both showed 90%.

**Hub communication is serialised properly.** Every request goes through one gate, including
reading the response body — a legacy hub answers one request at a time and returns truncated JSON
when calls overlap. Dropped connections are retried instead of silently losing the command.

**Scenes are exposed**, which is the only way to move a group of shades in unison.

**It only offers stop where the hub honours it.** A Gen 2 hub halts a moving shade; a Gen 1 hub
accepts the stop command and ignores it. So Hold is offered on Gen 2 hubs and not on Gen 1. On
either, sending a shade a new position also stops it where you want.

**It has no runtime dependencies**, so it adds no third-party code to your Homebridge install.
Hub responses are size-capped and streamed, shade names are sanitised before they reach your logs
or HomeKit, and the configured host is validated.

## Migrating from an earlier plugin

**Uninstall the old package first.** If both are installed, both claim the `PowerView` platform
name and Homebridge drops your cached shades instead of migrating them — they come back as new
tiles with no room or automations.

1. Stop Homebridge.
2. Uninstall the old plugin: `npm uninstall -g homebridge-powerview-universal` (or `homebridge-powerview-3`, `homebridge-powerview-2`)
3. Install `homebridge-powerview-gen1-gen2`.
4. Update your config: keep `"platform": "PowerView"` and add `"name": "PowerView"` if missing.
5. Remove any old **PowerView** platform entry that pointed at the v2 package, then add the platform again for v3.
6. Restart Homebridge.

This plugin was published as `homebridge-powerview-universal` until 4.7.0; the code and settings
are unchanged. With only one PowerView plugin installed, Homebridge re-associates your existing
shades to the new name automatically and logs that it did so; your rooms and automations survive.

## Shade examples

Tap an accessory to open/close; long-press for a custom position.

### Horizontal and vertical vanes

Use **Details** after a long-press to adjust tilt. For scenes: use **Closed** when setting vane tilt; use **0°** tilt when setting position.

### Top-down/bottom-up

Two controls are created per shade (bottom and top), which can be used independently or in scenes.

## Releases

Version history for installers is in [RELEASE_NOTES.md](RELEASE_NOTES.md). Detailed developer notes are in [CHANGELOG.md](CHANGELOG.md).

## Development

```bash
npm install
npm run build
npm run lint
npm test
```

## License

ISC. See [LICENSE](LICENSE) for the full text and the copyright chain.

# Changelog

## 0.3.25 — 2026-12-14

- **Fix: Last saved could jump past pictures that were never saved,** and the next Scan with **Start from last saved** then hid them as "older than the last saved one". Three ways, all fixed:
  - **A run with Prompt contains / but not or Model contains** moved Last saved past the pictures those filters left out. Now, like Favorites only, a run with any of these filters leaves Last saved where it is, and the log says so when it starts. Start from last saved still applies to its Scan.
  - **Test 1 on a project's first run.** The quick start's own order (Scan, Test 1, Download) set Last saved at the one picture Test 1 saved, so the Download found nothing older.
  - **A project's first run with some pictures unticked, failed or deferred.** The run rightly set no Last saved, but the next Scan worked one out from that run's saves and skipped the rest.
- **Fix: Stop pressed while Flow was upscaling a picture gave that picture up at once**, though the log said "Stopping after the current file…". Flow still finished the upscale and downloaded it, so the file landed loose in Downloads under Flow's own name and wasn't in the history, and the next run used another upscale on it and saved it again. Now Stop waits for that picture's file (the card says so), saves it in its folder and records it, then stops. Checked in the harness: Stop during an upscale saved and recorded that picture, and the next run skipped it.
- **The pause after each upscale is now random, 3 to 5 s, instead of a flat 8 s,** and there's none after the last picture. **Options → Upscaling → Pause between** has two numbers (set both the same for a fixed pause). An older saved pause is replaced by the new 3 to 5 s. Run estimates count the middle of the range.
- A Scan still works Last saved out from past runs for history saved before 0.3.18, or restored from an older backup. Saves that didn't move it when they were made are now marked in the manifest (`noSpot`, in the JSON export), so it never takes it from those. A project already hit by this shows its Last saved under **To**; untick **Start from last saved** once to get the pictures it skipped.

## 0.3.24 — 2026-12-14

- **Favorites only.** A new box at the top of **Options → Filters** takes just the pictures and videos you've hearted in Flow, so downloading your picks is tick, Scan, Download instead of unticking the rest by hand. It's remembered like the other filters, and the Filters heading says "favorites only" while it's on. The hearts come from Flow's project listing (each grid entry carries one), so the grid doesn't need scrolling; checked live against every tile of a 63-picture project, 39 hearted.
- With Favorites only, **Start from last saved** doesn't apply (a picture hearted later is still found; the history still skips what's saved), and those runs never move **Last saved**, so a later full run doesn't skip the pictures they left out.
- The Scan line in the log counts the favorites, the skip summary counts "not favorites", and the `.json` sidecar's `item` has `favorite`. A Scan with nothing hearted says so.
- **Fix: in Upscaled mode, Flow's menu stayed open after each picture Flow had already made at 2K.** A 39-picture 2K run (37 of them made at 2K) left a screen full of open menus, each offering **Move to trash** and **Flag output**, one stray click away. For those pictures the script backs out of the Download submenu without picking a size, and its Escape closed only the submenu. Now, after Escape, it clicks beside the menu (on its backdrop) and, if need be, presses the picture's menu button again, then checks that none is left open. It never clicks anything inside the menu. If one still stays open, the log says so (reloading the Flow tab closes it). Checked live: the main menu that Escape left open closed on the backdrop click.
- Harness: pictures 1, 4, 7 (a video) and 10 are hearted, and `&menu=flow` makes its menus act like Flow's: they stay open after a download and ignore an Escape sent to the page.

## 0.3.23 — 2026-12-13

- **Fix: 2K runs stopped at pictures Flow already made at 2K, and paused upscaling for 24 hours.** Newer models (Nano Banana 3) make 2K pictures, so Flow's Download menu shows **2K Original size (2K)** with only **4K** and **8K Upscaled**, both locked on most plans. The script found no 2K Upscaled entry, read the greyed-out 4K and 8K as "no upscales left", and recorded the daily limit after 97 upscales. Now it saves those pictures' original as the 2K copy (tagged `[2K Original]`, in the same folder as the 2K upscales, counted as done at 2K). That's quick and doesn't count towards Flow's daily limit. If the file it gets is smaller than 2K, the picture is deferred instead.
- **Only a greyed-out entry at or below the size you want counts as the limit.** A greyed 4K or 8K is just locked on the plan. A menu with no entry for your size now defers that picture with the menu's text, instead of stopping the run.
- **Time estimates leave those pictures out of the upscale count.** A picture about 3 MB in Flow's listing (a 1K one is under 1 MB) is counted as a quick save, so Scan and the progress card no longer say the limit will end the run far too soon.
- **One download at a time across Flow tabs.** With two tabs downloading, each saved its whole copy of the history after every file, so each wiped out what the other had just recorded (those pictures would have been offered again), and both used up the same upscale limit. Now a second tab won't start while another is running, and the log says why. If the running tab was closed, the lock lets go after about 3 minutes.
- **A save is recorded on top of the stored history**, not over it, so nothing another tab or a restore recorded meanwhile is lost.
- Harness: the third picture acts like a 2K-made one.

## 0.3.22 — 2026-11-28

- **The full prompt goes in the sidecars.** The `.json` sidecar's `item` now has a `prompt` field with the prompt as typed in Flow, beside `title`, which is Flow's short auto title (for example "Woman posing in heavy rain"). The `.txt` sidecar starts with `Title:` and ends with the full prompt under `Prompt:`, on as many lines as it takes (it used to show only the title, labelled "Prompt / title"). The per-run CSV manifest has a new `prompt` column.
- **Prompt contains / but not** now look in the full prompt as well as the title.
- File names are unchanged: they keep the short title, never the long prompt. The File name choices now say "title" instead of "prompt".
- Prompts aren't kept in Tampermonkey's storage, so the history doesn't grow. **Tools → Manifest (CSV)** and **(JSON)** fill them in from the last Scan in the tab.
- **Fix: with Save with → Tampermonkey, a whole run could land loose in Downloads without a word.** When Tampermonkey refuses a download (its Download Mode is Disabled, Browser API without the downloads permission, or a file type that isn't whitelisted), the script saves the file as a plain download so nothing is lost, but it never said so and carried on, file after file. Now the log says what Tampermonkey refused and what to change, the manifest's status says "without folders", and the run stops: at once for a setting error, after three in a row otherwise.
- **A Tampermonkey-mode run with folders won't start while Tampermonkey's Download Mode is Native or Disabled.** Native saves files but can't make folders. The **Saving & folders** heading shows a warning then, and the note under it gives Tampermonkey's settings for folders (Download Mode: Browser API, the downloads permission confirmed, the file types whitelisted). Sidecars are written in either Save with mode; the old note said they needed Tampermonkey mode.
- Harness: `&tm=native`, `&tm=disabled` and `&tm=deny` exercise the above.

## 0.3.21 — 2026-11-09

- **Folder per size.** A new tick under **Saving & folders** (Tampermonkey mode) puts each save into a folder named
  after its quality, before the project and month folders: `Upscaled2K` (or `Upscaled4K`, `Upscaled1080p`, after the
  size you chose) for upscaled copies, `Original1K` for original pictures and `Original` for original clips. Off by
  default. Meant for a folder watcher that takes the upscales and archives the originals, so no sorting by hand.

## 0.3.20 — 2026-11-08

- **Two progress bars.** **This run** starts at 0% and fills to where the upscale limit is expected to stop the run (for example *18 / 60 upscales*). If nothing will cut the run short, it follows what you selected instead. **Folder** shows how much of the whole project is saved at the chosen resolution, counting earlier runs and hand marks, and ignoring dates and ticks (for example *3,816 / 7,105 saved*). The small card shows both.
- If a run is just the rest of the folder and nothing can stop it, only the Folder bar shows.

## 0.3.19 — 2026-11-08

- **"Upscaling failed!" no longer counts as the daily limit.** Two of those in a row used to stop the run and block upscaling for 24 hours, even after only 31 upscales. Now the script waits and tries the same picture again after 1, 5 and 15 minutes. If all four tries fail it stops the run, but sets no pause.
- **A recorded limit gets checked.** While upscaling is paused, **Download** tries one upscale first. If it works, the pause ends by itself and the run carries on. Automatic runs still wait it out.
- When Flow refuses an upscale, the log now shows the server's answer too, to help tell a real limit from a temporary problem.

## 0.3.18 — 2026-11-05

- **Each project remembers where you got to, separately for each quality.** The Download tab shows, for example, *Last saved in LUNA 2: Original 2026-10-29 00:03 · 2K 2026-10-08 04:01*. Pictures and videos, and Original, 2K and 4K, each have their own date. A Scan works it out from your past runs the first time.
- **New: Start from last saved** (on by default). Each project picks up from its own date at the chosen quality, so there's no need to retype From. A later From still applies, and a project with no date yet goes by From. A failed, deferred or unticked picture holds the date back so the next run tries it again. Hand marks never move it.
- **Hand marks are now called out.** Scan says how many "already downloaded" pictures were only marked by hand with no file saved, and points to **Tools → Undo marks in range** when they're why nothing matches.
- Backups carry the dates, and **Clear history** clears them.

## 0.3.17 — 2026-11-03

- **Fix: pictures in the Trash were downloaded.** Flow lists them with the rest, marked as in the Trash, and the script read that mark as "is a video". They're now skipped. **Include pictures in the project's Trash** (Options → Filters, off by default) brings them back.
- **"Include pictures not shown in the project grid" is now two boxes.** **Include earlier versions of edited pictures** gets the older versions Flow stacks under an edited picture's tile. **Include reference images used in prompts** gets the pictures used as ingredients. If you had the old box ticked, both start ticked.
- **No more duplicate 2K files.** Most of what the old box added were the 2K and 1080p copies Flow keeps of pictures you upscaled. Those copies are no longer saved as separate files. Pictures nothing in the project points to any more count as deleted and go with the Trash.
- **Finding tiles is steadier.** Pictures in the Trash are no longer counted when working out where a picture sits in the grid.

## 0.3.16 — 2026-10-30

- **See what was deferred, and why.** Click **⏭ N deferred** on the progress card (or **See the N deferred and why** once the run ends) to list each deferred picture with its reason: the upscale limit, the per-run budget, its tile not found in the grid, another project, and so on. The log also sums up the reasons at the end of the run. When a limit stops a run, every picture it didn't reach now counts as deferred.
- **Mark pictures done or not done by hand.** After a Scan, **Mark ticked as done** and **Mark ticked as not done** change the history for just the ticked pictures, at the chosen quality. Each row shows whether it's already saved, marked done, or saved only at original.

## 0.3.15 — 2026-10-28

- **Time estimates now count the upscale limit.** Scan says whether the daily limit will end the run, when (about how long and at what time), how many upscales fit before it, how long upscaling everything would take with no limit, and how many more days the rest needs. The progress card counts down to the limit during a run. **Max per run** and a pause after the limit was hit are counted too.
- **The script learns Flow's daily limit.** When Flow stops a run at its limit, it remembers how many upscales Flow allowed in the 24 hours before. The highest count seen is used, so a false alarm can't lower it. A **Daily cap** you set wins over it. Backups carry it.

## 0.3.14 — 2026-10-28

- **New: Tools → Undo marks in range.** It takes back "Mark all current as done" for the pictures between From and To at the chosen quality. Pictures the script really downloaded stay counted.
- **Fix: Mark all current as done ignored From/To** and marked every picture in the project, including ones never saved at that quality. It now only marks between From and To.
- **2K runs no longer sweep the whole project from the top when one picture isn't where expected.** When its place in the grid is known, the script now looks a few screens up and down from there, then moves on. The full sweep from the top only runs when the grid order isn't known.

## 0.3.13 — 2026-10-25

- **Fix: uploads saved before 0.3.12 still came down again in 2K runs.** Skip already saved now treats an uploaded picture (its title is a file name such as `<hash>.jpg`) as done once its original is in the history, since Flow can't upscale it.

## 0.3.12 — 2026-10-24

- **Pick items by hand.** After a Scan, Matching items lists every match with a thumbnail and a checkbox. Untick what you don't want (Shift-click for a range, or Untick all and tick a few); the next Download or Test 1 leaves those out, and the button shows the ticked count. Unticked items aren't marked as done.
- **Hide the round button** (Options → Panel). **Alt+Shift+F** opens and closes the panel at any time, and Tampermonkey's menu has **Open Flow Export**.
- **Fix: reference images made 2K runs crawl.** Pictures not in the project grid (shown with *Include pictures not shown in the project grid*) were searched for by scrolling the whole grid, one by one, before being deferred. Flow can only upscale from the grid, so they're now saved at original quality straight away and count as done for 2K runs.
- **Fix: uploads re-downloaded on every 2K run.** When Flow's menu offers only a plain Download (no sizes), the original was saved silently and never counted as done for 2K. The log now says so, and the item counts as done.
- **If an upscale fails, save the original meanwhile** is now off by default (existing installs keep their setting).
- The Scan summary says how many matches can't be upscaled.

## 0.3.11 — 2026-10-24

- **The round ⬇ Flow Export button can be dragged too.** Drag it anywhere; a plain click still opens the panel. It shares its spot with the panel and the run card.
- Opening the panel from a button near the left edge no longer moves the button when the panel closes.

## 0.3.10 — 2026-10-23

- **4K counts separately from 2K.** A 4K run downloads items whose 2K (or 1080p) is already saved. The original, the standard upscale and 4K each have their own entry in the history; existing upscaled entries count as 2K / 1080p.
- If 4K isn't available (locked on your plan) and Flow's menu only offers a size that is already saved, the item is deferred instead of saved again.
- README: new FAQ entries on how the history tracks each quality and why a 2K run can save some originals; harness switches documented.

## 0.3.9 — 2026-10-23

- **"Stop the run" on the daily limit now really stops.** Flow doesn't always word the limit clearly, so the script took it for an ordinary failed upscale and saved originals instead. Now two failed upscales in a row, or upscale entries greyed out in Flow's menu, count as the daily limit and follow the **On the daily limit** setting.
- **An original saved after a failed upscale no longer counts as done for upscaled runs.** The item stays queued and the next upscaled run tries the upscale again, without saving the original a second time. The same goes for "continue with originals" after the limit: items whose original is already saved are not downloaded again.
- Pressing Stop during an upscale no longer saves the original as a fallback.
- The history now records the quality each file was saved at (for example "2K Upscaled").

## 0.3.8 — 2026-10-23

- **Videos can be upscaled too.** The Download tab has a quality switch for each type: **Pictures** (Original | Upscaled 2K) and **Videos** (Original | Upscaled 1080p), so they can be mixed. Upscaled videos go through Flow's own video menu (270p GIF / 720p Original / 1080p Upscaled / 4K Upscaled) and are saved as `… [1080p Upscaled].mp4`. **Video size** sits next to **Picture size** under Options → Upscaling.
- Video upscales get three times the upscale timeout and their own time estimate.
- Each quality row only shows when that type is ticked.

## 0.3.7 — 2026-10-23

- **Settings lock while a run is going.** Every option, the project list and the buttons that change state (Clear history, Import backup, Reset limit pause, Learn) are disabled until the run ends, with a note saying why. The run uses what was set when it started; before, a button such as Export backup saved the form and could change a run partway through.
- **README rewritten as a how-to guide:** installing Tampermonkey, updating, downloading at original quality and at 2K, the panel, an FAQ (what counts as already downloaded, using Flow or other tabs during a run, minimizing) and tips for new users.

## 0.3.6 — 2026-10-23

- **Cleaner, tabbed panel.** A status strip at the top (signed in, project, history count, upscales in the last 24 h), then three tabs: **Download** (dates, type, quality, buttons, progress card), **Options** (filters, upscaling, projects, saving, automation, each heading showing its current settings) and **Tools** (history, exports, backup, Diagnose, Learn, Advanced).
- **Progress card** with a big "3 / 11" count, bar, the current step, time left and a saved/failed/deferred tally. After a scan, the Download button shows how many items it would fetch.
- **Small run card during downloads.** The panel shrinks to a short card in the bottom corner so Chrome's download pop-up (top right) no longer covers the progress. ⤢ opens the full panel; it comes back by itself when the run ends.
- **Drag the panel** by its header; it remembers the spot (double-click the header to reset).
- **Log folded by default** with a new-lines badge; it opens on its own when something fails or is deferred, and has a Copy button.
- A hideable tip explains how to turn off Chrome's download pop-up.

## 0.3.5 — 2026-10-23

- **Upscaled mode no longer re-scrolls the whole grid for every picture.** Flow's grid is virtual and sorted newest first by a timestamp in the listing, so the script jumps straight to where each picture should be and corrects from the tiles on screen (on a real 5,500-tile project every test picture was found within two jumps, in 1–6 s). Pictures Flow does not show in the grid are recognised quickly instead of after a full sweep; the full sweep remains only as a fallback.
- **Live activity line** under the buttons: which picture is being worked on, the current step ("Scrolling the grid to it", "Flow is upscaling to 2K… 6 s", "Waiting before the next picture… 5 s left", "⏸ Paused"), and about how long the run has left.
- **Scan (dry run) shows a clear summary** under the buttons (what would be downloaded or upscaled, a time estimate, what was skipped) and scrolls to the list of matching items, now headed with its count.
- The panel header shows the installed version (it always said v0.3.0).

## 0.3.4 — 2026-10-23

- **Upscaled runs pause while the Flow tab is hidden** instead of deferring every picture. The log shows "⏸ Paused: the Flow tab is hidden" and the run carries on when you switch back; a picture interrupted by switching away is retried, not deferred.
- **Fix: some pictures were treated as videos** and failed with "no download URL available". A flag on Flow's grid entries that older notes read as "is video" is set on ordinary pictures too (299 of 323 "videos" in a real project were pictures). The generation record now decides the kind.

## 0.3.3 — 2026-10-23

- **Fix: Upscaled mode deferred every picture on the live site.** Flow reveals each tile's hover toolbar with CSS `:hover`, which scripted mouse events cannot trigger, so the script never saw a visible "More options" button. It now clicks the labelled menu button even while hidden; Flow opens the menu normally (verified on flow.google.com).
- Locked sizes (such as 4K behind "Upgrade") are skipped; the best enabled upscaled size is used instead.
- Test harness hides its tile toolbar with CSS `:hover` and disables 4K, like Flow.

## 0.3.2 — 2026-10-23

- **Fix: every picture was listed twice on the live site.** Flow's generation records carry the media id in their first field, not the third as older open-source notes said, so grid entries and records never merged. The parser now works out the layout from the data itself (verified against a real project) and both layouts are covered by tests.
- Pictures that only appear as generation records and not in the project grid (in practice, reference images used in prompts) are skipped by default; tick *Include pictures not shown in the project grid* to get them. The scan log shows how many there are.

## 0.3.1 — 2026-10-23

- **Fix: the ⬇ Flow Export button never appeared on flow.google.com.** Flow enforces Trusted Types, which blocks building the panel from an HTML string. Panel markup now goes through a Trusted Types policy, with a node-by-node fallback builder if a policy cannot be created.
- The panel re-mounts if the page removes it and logs a clear console error instead of failing silently.
- Test harness: `?tt=1` enforces Trusted Types like Flow, `?tt=strict` also forces the fallback builder.

## 0.3.0 — 2026-10-06

- **Learn mode**: watch Flow's own traffic and the menus you click while downloading one picture by hand, then propose and apply the current RPC ids and menu labels.
- **Test 1 picture** button to validate the whole path before a bulk run.
- **Manifest**: CSV after each run plus full CSV/JSON export; optional `.txt`/`.json` prompt sidecar next to each file.
- **Folders**: per-project and per-month folders and a choice of filename pattern (Tampermonkey mode).
- **Automation**: "Run on page load if last run older than N h", auto project for Upscaled mode, desktop notifications, and `schedule/Register-FlowTask.ps1` to open Flow daily via Task Scheduler.
- **Limits**: local daily upscale cap that pauses before Flow refuses, "upscales in last 24 h" counter, credit balance lookup.
- **Backup**: export/import settings + history, "Mark all current as done".
- **Filters**: prompt keyword include/exclude (with `/regex/`), model contains, exclude uploaded reference images (experimental).
- Auto-update headers pointing at the GitHub repo; MIT license; `npm test`.

## 0.2.0 — 2026-10-06

- Upscaled quality mode driving Flow's own Download menu, with pacing, per-file completion waits, toast watching for "upscale failed" and the daily limit, deferral of unreachable tiles, and backoff after repeated failures.

## 0.1.0 — 2026-10-06

- First version: list project media via Flow's internal RPCs, filter by date and type, download originals with date-based filenames, dedupe history, auto-check timer, Diagnose export.

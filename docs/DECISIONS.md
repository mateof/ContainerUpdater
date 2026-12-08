# Technical decisions

*[Español](DECISIONS.es.md)*

Why each choice, and what was ruled out. The repo records the "what"; this
records the "why", which is what you cannot work out by reading the code.

## Findings that shaped the design

Verified live against the real registries and the local Docker, not assumed.
Several of them contradict the documentation or what gets repeated around.

| Finding | Consequence |
|---|---|
| Manifest `HEAD`s on Docker Hub do **not** count against the quota | The hot detection path is free |
| The Docker Hub token is scoped **per repository** | Cache by `(host, repo, scope)`, not globally |
| `lscr.io` issues the challenge with `realm="https://ghcr.io/token"` | The realm has to be read from the header; hardcoding it breaks linuxserver.io |
| Public `quay.io` answers 200 **with no challenge** | The unauthenticated branch is needed |
| GHCR returns **403**, not 401, for a private or non-existent repository | Tell "credentials missing" apart from "does not exist" |
| `nginx:alpine` has **two** `RepoDigests` | The comparison is against a set, not a string |
| Podman returns an empty `precpu_stats` with `stream=false` | The standard CPU% formula yields rubbish |
| Three different Compose projects **all** called `docker` | The project key is `(name, directory)` |
| Podman assigns `RepoDigests` to locally built images | The "no digest means local" heuristic does not work |
| Docker Hub answers 401 the same for private and non-existent | Its public API is used instead, which does distinguish 404 |
| Podman 5.4 reports `blkio` for `vda` (252:0) as `major: 0, minor: 252` | Device pairs that match nothing are tried swapped |
| Podman 5.4 `system_cpu_usage` advances about 5% of wall time times CPUs, not the host CPU time Docker reports | An idle container came out at 98%: a system delta under a quarter of what is expected is discarded and wall time is used |
| On DSM (kernel 4.4) the `blkio` controller exports no statistics at all | The per-container split is empty there; start and stop markers on the disk chart are what is left |
| Podman 5.4's compat image inspect has no `Config.Healthcheck` | It is read from `/libpod/images/{id}/json`, which does carry it |
| Podman 5.4 does not merge a partial healthcheck (only `interval`) with the image's: it keeps the image's whole | When the compose file has no `test`, the image's test and timings are written into it |
| Podman 5.4's compat inspect returns `LogConfig.Config: null` although `max-size` is applied | Null options are treated as unknown: only the driver is compared |

## Cookie session, not JWT

The deciding reason is the metrics stream: `EventSource` does not accept headers,
so with a JWT the token would have to go in the query string and would end up in
the DSM proxy logs. With an `httpOnly` cookie it works with no extra effort, it
is immune to XSS exfiltration, and revoking is deleting a row.

JWT in `localStorage` was ruled out: exfiltrable by XSS and with no real
revocation short of keeping a blocklist, which is exactly the session table it
was meant to avoid.

## Argon2id via `@node-rs/argon2`

It publishes prebuilt binaries for `linux-arm64-musl`, `linux-arm64-gnu`,
`linux-x64-musl` and `linux-x64-gnu`. Zero compilation on both Alpine and Debian
and on both architectures that have to be covered.

The classic `argon2` package was ruled out: it uses node-gyp and would mean
carrying a toolchain in the final image or compiling under emulation. bcrypt was
ruled out: it silently truncates at 72 bytes and is far less memory-hard.

## Envelope encryption with `node:crypto`

A master key from the environment wraps a data key generated on first start.
Rotating the master key means re-wrapping one key, not re-encrypting every row.

The AAD binds each ciphertext to its row and key version: without it, copying the
blob from one registry to another in the database would decrypt the neighbour's
secret.

libsodium was ruled out: another native dependency to compile on arm64 in
exchange for nothing AES-256-GCM does not cover. `crypto.createCipher` was ruled
out, deprecated and with a derived IV. AES-CBC was ruled out, unauthenticated.

**Losing the key does not stop it starting.** The app enters degraded mode,
deletes nothing and warns. Deleting is always a manual action by the user. A
failed startup because a credential could not be decrypted would be a far worse
failure than the loss itself.

## SQLite with WAL

It allows reading while writing, which is the actual pattern: the scheduler
writes results while the interface queries the inventory. `synchronous=NORMAL`
rather than `FULL` because an fsync per transaction punishes the NAS disk and all
that is risked on a power cut is the last check.

**Live metrics do not go to disk.** Writing every few seconds per container wakes
the drives constantly to store data almost nobody looks at. Ring buffer in
memory, rolled up to disk only if the user turns on history.

## SSE, not WebSocket

One-way flow, the cookie travels on its own, the browser reconnects by itself,
and it gets through the DSM reverse proxy without configuring `Upgrade`, which is
a classic source of "works locally, not on the NAS".

Keeping `stats?stream=true` open per container was ruled out: thirty containers
would be thirty permanent connections and thirty messages a second, vastly more
than is needed to draw a chart.

## One sampler, and only while somebody is watching

Ten open tabs generate the same work as one. And with the tab hidden, the
interface closes the connection, at which point the server stops sampling
entirely. On a NAS that is the difference between an app that gets in the way and
one you do not notice.

## uPlot, not Recharts

uPlot draws on canvas: a thousand points are a thousand draw operations, not a
thousand DOM nodes. SVG-based libraries generate hundreds of nodes per chart and
with thirty containers a NAS browser crawls. 45 KB against considerably more.

## Our own `/proc` reader

`systeminformation` was ruled out: it reads **fixed** `/proc` paths, meaning the
container's namespace rather than the NAS's. It would return the container's own
memory and CPU while passing them off as the system's, which is worse than
showing nothing. It takes no prefix, so there is no way to point it at
`/host/proc`.

Our own reader is a few dozen lines, has no dependencies and tells the truth.

## croner

Zero dependencies, time zones and overlap protection out of the box. BullMQ and
Agenda were ruled out: they need Redis or MongoDB to schedule four tasks on a
NAS. `node-cron` was ruled out: no overlap protection.

## grammY with long polling

The NAS is behind NAT. A webhook would mean opening a port and holding a valid
certificate; long polling only makes outbound HTTPS.

`drop_pending_updates` at startup matters: after a NAS restart, Telegram has the
messages from while it was off queued up, and without this the bot would run an
`/update` from hours ago the moment it came back.

telegraf (irregular maintenance) and node-telegram-bot-api (old API, poor types)
were ruled out.

## HTML, not MarkdownV2, on Telegram

Image references contain `.`, `-`, `_` and `/`, and MarkdownV2 forces escaping
every one of those characters. It is a guaranteed source of broken messages. In
HTML there are only three characters to escape.

## Deduplication by digest

The key is `sha256(channel|type|reference|digest|chat)`. Because it includes the
digest, while `latest` points at the same image nothing is sent again, but as
soon as it points at a new one the notification goes out by itself. It meets both
requirements with a single mechanism.

The row is **reserved before sending** and deleted if the send fails. Sending
first and recording afterwards would lose the mark if the process died in between
and would notify twice.

## Nonces on the bot buttons

The `callback_data` carries a short-lived identifier held on the server, not the
action in the clear. Without this, an "Update now" button left in the chat
history could be pressed months later and fire an update nobody expects. On top
of that, Telegram caps `callback_data` at 64 bytes and an image reference goes
well past it.

## `--no-deps` by default

The request was to "restart the project", but in practice you almost never want
to take the stack database down to update the frontend. By default only the
affected service is recreated; recreating the whole project is available as an
explicit option and warns what it entails.

## Self-update through an external helper

A process cannot recreate its own container: stopping it kills it halfway and
leaves the container in an indeterminate state. The answer is to delegate to an
ephemeral container that survives the restart (verified: a container launched by
another stays alive even when the launcher disappears, because the daemon is what
manages them).

Three decisions inside this:

**The helper runs the OLD image.** It is the one already known to start. If it
used the new one and that image were broken, nobody would be left able to go
back.

**Everything checkable happens beforehand.** The pull, verifying the image really
exists and validating the YAML all happen while the app is still standing: if
something fails there, a normal error is returned and nothing has happened. The
helper is handed decisions already made, because the less it has to decide, the
less can go wrong when there is no panel left to look at.

**The log goes to `/data`, not stdout.** While the helper works there is no
interface, and when it finishes it deletes itself. A persistent file is the only
thing left to diagnose with.

What is **not** solved: with Compose there is no reliable rollback. Compose
deletes the previous container and going back would mean changing the tag in the
user's YAML. You are warned before confirming rather than discovering it on
failure. With direct recreation there is automatic restore, verified.

It is also not offered from Telegram: the panel goes down for a few seconds and
from a phone there would be no way to see what happened.

## `bookworm-slim`, not Alpine

`better-sqlite3` compiles from source, and builder and runtime have to share libc
or the `.node` will not load. glibc gives a more predictable build than musl in
exchange for a few MB.

Only the stage compiling native code is emulated under QEMU; the Vite and
TypeScript ones carry `--platform=$BUILDPLATFORM`, because they are the expensive
part and emulating them multiplies build time.

## `react-router-dom` pinned to 7.18.2

There is an open advisory about RSC mode, which this app does not use (purely
client-side router, no server actions). `npm audit` proposes dropping to 7.11.0,
but that version drags in **fourteen** old advisories instead of one. The current
version is the option with the least real exposure.

Revisit when they publish a forward fix.

## Recreating a service with `up --force-recreate`, not `rm` and `up`

The "recreate" action runs:

```bash
docker compose up -d --force-recreate <service>
```

Until 0.30.1 it ran `rm -f -s <service>` and then `up -d <service>`, on the belief
that `--force-recreate` also recreated the dependencies. Measured on Podman with
Compose v2.32.4 (the version in the image), it does not when the service is named:

- A running dependency keeps its container, also with `network_mode: service:vpn`
  and with `depends_on` plus `restart: true`.
- A stopped dependency is started; one whose definition changed is recreated. The
  two-step sequence does exactly the same in both cases.
- **Anonymous volumes are the difference.** Compose carries them over from the
  existing container. After `rm` there is none, so the new container starts with
  empty volumes and the previous ones are left orphaned, with no warning.

`--no-deps` was ruled out: it does not start the dependencies if they were down.

## Compose edits are checked before they are written

Up to 0.30.1, editing a compose file rewrote unquoted numbers across the whole
file: `mode: 0700` became `700` and `UMASK: 022` became `22`. YAML 1.2 reads them
as decimal and the `yaml` library prints the value, while Compose reads them as
octal. Numbers now keep their original spelling, and the result is compared with
the original: if anything outside the service's healthcheck and logging changes
(including another service sharing a block through an anchor), nothing is written.
Spacing may still change, comments and values do not.

## Service actions share a queue with the updates

Recreating, stopping or starting a service goes through the same queue as an
update, and lands in the same history. They are conceptually different
operations, but they share the two properties that matter: they cannot overlap on
the same project without corrupting its state, and it is worth being able to look
afterwards at what was done and with what output.

Keeping two independent queues would have allowed a recreate and an update to
collide, which is the failure the queue existed to prevent.

## Project operations also became queued jobs

Bringing a project up used to run Compose inside the HTTP request. It was the
same mistake already fixed for the updates: a large stack takes longer than the
browser or the DSM proxy will hold the connection, and meanwhile there was no way
to see how it was going. Now they share the queue, the history and the live
output with everything else.

## Reactive detection of local images

The "no `RepoDigests` means a local image" heuristic fails: Podman assigns them a
digest anyway, so they get queried against Docker Hub, where they do not exist,
and the user sees an "authentication required" that means nothing.

It is solved by **reacting to the result** rather than guessing: when the registry
confirms the repository does not exist, the image is marked as locally built and
left out of future checks. It corrects itself and the message explains what is
actually going on.

## Project creation writes to a separate folder

The recommended mount puts the projects folder read-only, because until then only
the YAML had to be read. Creating projects needs write access, and the obvious
move would have been to drop the `:ro`.

It goes in a **separate mount** for a specific reason: the risk of writing is not
symmetric. Reading the wrong file is harmless; overwriting the compose of a stack
in production is not. Confining writes to one subfolder means a bug in the
creation path cannot reach the stacks that already work, and the cost is one
extra line in the compose.

The consequence is that without that mount the feature is simply off. That is
deliberate too: silently falling back to writing wherever there happens to be
permission would be the worst of both.

## The `.env` is not encrypted on disk

Compose has to read it in the clear, and so does anything else that brings the
stack up over SSH or from Container Manager. Encrypting it on disk would mean
only this app could start the project, which trades a real capability for the
appearance of security.

What is done instead is what actually holds:

- `0600` permissions, so it is not readable by the rest of the system.
- Values whose key looks like it names a secret are masked in the interface, and
  revealing one is a separate, audited request for that single variable rather
  than a dump of the file.
- Each save archives the previous version encrypted in the database, with the
  same envelope as the registry credentials. A backup of a secret is still a
  secret.

Materialising the file only for the duration of the Compose run and deleting it
afterwards was considered and ruled out: it would break every use outside the
app, and a stack you cannot start over SSH is a trap for whoever inherits it.

## Any project can be edited, not only the ones created here

The first version only allowed editing what the app had created, on the argument
that overwriting a file somebody else wrote destroys trust. That argument does
not hold: on a personal NAS that "somebody else" is the user, and the app could
already do considerably more destructive things to those projects (`down`,
recreating services) than editing a text file.

The practical result was that the feature was useless to precisely the people who
needed it: on a real NAS every project was made by the user in Container Manager,
so the button was always disabled.

What decides now is what actually determines whether writing is possible:

1. The YAML is reachable from the container.
2. There is a single compose file. With several it is not clear which to edit,
   and picking one would be guessing about the user's configuration.
3. The folder is writable.

All three reasons travel to the interface, which says which one is failing rather
than leaving a disabled button saying nothing, which is exactly what it did
before.

### Consequence in the data model

`managed_projects.name` stopped being UNIQUE. While only projects created here
were recorded, with validated names, the constraint was fine; as soon as outside
ones come in, it would reject the second project called `docker`, which is a real
and documented case (ADR-004). Identity moved to the directory, and a
`created_here` column tells apart what was created here, which has to stay
visible even with no containers, from what has merely been edited.

For the same reason, files are addressed by **project key** rather than by name.
Addressing by name would have walked back into ADR-004 through another door.

## Quarantine lets through what it cannot date

Waiting before auto-updating requires knowing when a version was published. That
date is not always there, and when it is it is not always usable: reproducible
builds pin the config blob's `created` field to a constant, almost always the
Unix epoch. Taking it at face value would make a freshly published image look
fifty years old and quarantine would always let it through, which is exactly the
opposite of what was asked for.

Hence dates before the year 2000 are discarded, and for Docker Hub the
`last_updated` field of its own API is preferred, which is reliable.

That leaves the case of not being able to find out at all. **The update is let
through**, and the interface says so. The alternative (holding back indefinitely
whatever cannot be dated) would turn any registry that does not publish OCI
labels into an auto-update that does not work and nobody knows why. A setting
that sometimes fails to protect is worse than one that never protects only if it
keeps quiet about it; saying it out loud makes it the honest option.

## Rolling back marks the version you leave as ignored

Undoing an update and nothing else would last until the next check: the checker
would see a new version again and auto-update would reapply it, probably that
same night. The feature would be a trap.

So when rolling back, the digest being left behind goes into `ignored_digest`.
**That specific digest** is ignored, not the image: the next version published
will still be applied, which is what you want. It is the same mechanism already
used by the "ignore this version" button in the Telegram alerts.

### And why retagging is necessary

Rolling back pulls the old version by digest and gives it back its original tag
before recreating. Without that step it would not work with Compose, because the
project file names the tag (`image: something:latest`) and not the digest: while
the tag points at the new version, bringing the project up would fetch it again.

That retagging also forced a `skipPull` option into the recreator. The first
version retagged and then immediately recreated, and the recreator pulled that
same tag from the registry: it fetched the new version again and undid the
rollback. The container ended up on exactly the version you were trying to leave,
the job finished as "successful" and there was not a single error in the log. It
was found by running a real rollback; neither typechecking nor type-level tests
could see it.

## The watchdog alerts on transitions, not on situations

A container that goes down produces **one** alert, not one every five minutes for
as long as it stays down. That requires keeping state, which is what the
`container_watch` table is for. Deriving it from the notification history does
not work: that history is purged by retention, so the same container would stop
alerting or alert twice depending on the day.

Three decisions inside that table:

- **The key is the name, not the id.** Recreating a container (which is what any
  update does) changes the id entirely, so keying by id would make every update
  look like one container vanishing and another being born.
- **Exiting with code 0 does not alert.** That is a clean stop, almost always
  somebody stopping it on purpose. Alerting on that means alerting the user about
  what they themselves just did, which is the fastest way to get alerts switched
  off.
- **The updater mutes what it is about to touch.** During an update a container
  goes through stopped, removed and recreated. Without that mute, every
  successful update would fire a down alert.

## Volumes are not pruned in bulk

An orphaned image can be pulled again; the data in a volume cannot. That is why
the disk space screen lists unused volumes one by one, with their size and which
project they came from, and offers no "clean everything" button. `docker volume
prune` exists for anyone who wants that risk, and we do not need to hand it over
ready-made.

"Nobody is using it" does not mean "it is disposable" either: it can be precisely
the data of something stopped in March and wanted back in October.

### Two daemon calls are required

`/system/df` computes sizes but returns volumes **without** their labels;
`/volumes` carries the labels but no size. Verified live against Podman. Joining
them is mandatory in order to say which project each volume came from, which is
the fact that lets you decide whether it is disposable.

The join has a trap: `/system/df` returns `Labels: {}`, an empty object rather
than null, so a `??` keeps it and the real labels are never used. Nothing fails;
the field just comes out blank.

## The backup carries no secrets

No registry passwords, no second-factor secret, no passkeys. A file that gets
downloaded and ends up in a downloads folder, in an email or on a shared drive is
no place for those, and everything omitted takes minutes to set up again. What
actually costs time to redo, and is therefore the core of the backup, are the
per-image policies.

Registries are exported, without their secret, so you know which ones to
configure again: a list of what is missing is worth more than nothing.

**Telegram chats are exported but not restored.** Registering an authorised chat
from a file would bypass the single-use link code, which is not bureaucracy: it
is the proof that whoever asks for access controls that chat. If importing a JSON
were enough, anyone able to upload a backup would add themselves as an
administrator of the bot.

## The service worker is deliberately cowardly

It exists for one thing: so the app can be installed on a phone's home screen and
start without the browser chrome. It does not try to work offline, because a
panel that manages live containers is useless without its server.

Three rules that avoid the classic disasters:

1. **It never touches `/api/`.** That is where mutations and the metrics SSE
   stream live, and a worker intercepting an `EventSource` breaks it in ways that
   are very hard to debug.
2. **It only caches hash-named assets.** Their content never changes, so serving
   them from cache cannot hand back a stale version.
3. **HTML always goes to the network first.** Serving a cached index would point
   at assets that no longer exist after a deploy, leaving the app broken until a
   forced reload.

It is registered with `updateViaCache: 'none'` and with the version in the URL,
because the server serves static files as `immutable` for a year and the browser
compares the script byte by byte: with a fixed URL and identical content, it
would never update.

## Launch options apply to one run and are never stored

Profiles and extra environment variables are chosen when you press "start" or
"update", and they are not remembered. It would be easy to keep them on the
project, and it was tempting: you would set the `debug` profile once and forget.

The reason not to is that automatic updates would then inherit them. Weeks
later a nightly update would bring up a service nobody asked for, and the only
place recording why would be a checkbox in a dialog nobody remembers ticking.
What the project runs would stop matching what its compose file says, with no
way to tell from the file itself. A one-off decision belongs to the run that
made it.

The dialog is only offered for `up` and `update`, which are the two actions
where Compose creates containers. `start`, `stop`, `restart` and `down` work on
what already exists, so a profile or a variable would change nothing there.

**There is no free-form arguments field.** It was the obvious way to cover
everything and it was asked for explicitly, but that text ends up on the
`docker compose` command line, and there `--project-directory /etc` or
`--file /anything` redirect what the whole operation points at. The service
account behind that command reads and writes real stacks. So the flags are a
closed list of the ones that are useful and cannot redirect anything, and the
open space is the environment variables, which are data and not options.

Variable names are validated (`[A-Za-z_][A-Za-z0-9_]*`) and a reserved list is
rejected: `PATH`, `HOME`, `DOCKER_HOST`, `COMPOSE_FILE` and friends. Those are
exactly the ones that would change which daemon is contacted or which file is
read. As a second lock, the user's variables are spread **first** in the child
process environment, so the fixed ones always win even if some day one slips
through the filter.

**What gets logged is what actually got applied**, not what arrived. The job log
listed the raw names at first, so it claimed a `PATH` had been set that never
left the server. A log that lies about what ran is worse than no log, so
discarded profiles are not announced and rejected variables are reported as
ignored, with the reason. Values are never written: the log is stored and shown
on screen, and that is where somebody would put a password.

A shell variable is not a container variable. It feeds `${VAR}` substitution in
the compose file, which is what makes `TAG=3.19` work; it only reaches the
process inside the container if the service declares it under `environment`.
The dialog says so, because the alternative is people wondering why their
`API_KEY` never arrived.

## Disk writes: `/proc/diskstats` is the source of truth

The disk watch comes from a real diagnosis on a Synology whose RAID 1 of two
SSDs was writing about 170 MB/min per disk. Three findings from that diagnosis
shaped the design:

- **The biggest culprit was not a container.** Emby, a DSM package, accounted for
  about 80 MB/min. The second one, about 12 MB/min, was healthchecks: dockerd
  rewrites `config.v2.json` and `hostconfig.json` with an fsync on every probe,
  and that is attributed to no container. A view built only per container would
  have missed both.
- **Bytes written per process do not rank culprits.** dockerd showed 48 MB/min
  in `/proc/<pid>/io` both with the disk at 170 and at 91. On btrfs the cost is
  fsyncs and metadata (average IO of about 16 KB, the metadata node size), not
  the bytes a process hands over.
- **So the alarm comes from each physical disk**, read from `/proc/diskstats`,
  and the per-container split is secondary, with an explicit "unattributed"
  series: the disk total minus what containers explain.

`diskstats` is read from the host `/proc` that is already mounted for the
system metrics. It is kernel memory: reading it never wakes a disk. The format
varies (14 fields on the DSM 4.4 kernel, 18 with discards, 20 with flushes) and
sectors are always 512 bytes there, whatever the device's real sector size.
Flushes are kept when the kernel provides them and are null on DSM.

Partitions, `md`, `dm-*`, `cachedev_*`, `loop`, `ram` and `zram` are told
apart with the container's own `/sys/class/block`, which shows the host
devices read-only without any extra mount (verified on Podman and on DSM).
When it cannot be read, the kernel naming rule is used (`sata3p5` and
`nvme0n1p1` carry a `p` because the disk name ends in a digit, `sda1` does not)
plus `/proc/mdstat`. Physical disks are watched by default.

### Per-container attribution is approximate, by design

Verified on the NAS: kernel 4.4.302+, cgroup v1, `blkio` organised as systemd
slices. btrfs writeback runs in kernel threads that are charged to the root
cgroup, not to the container that dirtied the pages. So `blkio` will very likely
fall short, and the view has to stay useful when containers add up to almost
nothing: the disk totals are exact on their own, "unattributed" is drawn as a
series in its own right, and the interface says the split is approximate.

On DSM it turned out worse than short: it is empty. The root of
`/sys/fs/cgroup/blkio` holds `blkio.reset_stats` and nothing else from the
controller, neither the CFQ statistics nor the throttling ones, and the SSDs run
`deadline` anyway. The controller has no policy registered, so Docker has nothing
to read and every container reports zero. Two workarounds were ruled out:
attributing by DSM slice (the slices have the same files as the root) and
`write_bytes` from `/proc/<pid>/io`, which measures dirtied pages, not disk cost
(dockerd showed 48 MB/min and the disk did not move when that changed). The
banner says so, and the start and stop markers below are the fallback.

Two traps in the split:

- **The same bytes appear at several layers.** A write to `cachedev_5` goes
  through LVM (`dm-8`), `md3` and the disk. Adding the layers would count it
  three times. When `blkio` has an entry for the disk itself, that one is used;
  otherwise the largest of the layers that land on that disk. This falls short
  for a container writing to two separate volumes on the same disk with no
  disk-level entry, which is an accepted cost.
- **Podman reports devices wrong.** For `vda` (252:0) the compat API returns
  `major: 0, minor: 252`. If a pair does not match any device, the swapped pair
  is tried.

The split is stored **per disk**, not as one total per container: on a RAID 1
each member really does receive the full write, and a single per-container
figure would have to choose between halving it and doubling it.

### RAID 1 members are not added up

Each member writes the same bytes, so each disk is measured and estimated on
its own counters. Lifetime is per physical disk: two SSDs at 120 MB/min each
wear at 120, not at 240.

### A background collector, against "only while somebody is watching"

An alert that only works with a tab open is not an alert. The collector is a
deliberate exception to the rule above: it only runs if the user turns on disk
watch (or history), it samples every 60 seconds and not every 5, it reads
cumulative counters, and it asks Docker for `stats` with `one-shot`, because it
only needs counters and not two samples. The 5 second live sampler for the
panel stays as it was.

Rates are deltas over the time actually measured with a monotonic clock, never
over the configured interval, so a late tick neither inflates nor deflates
anything. A counter that goes down (a restarted container, a counter back at
zero) counts what it has accumulated since zero. A container created during the
interval, which is what every update produces, counts from zero instead of
losing its first minute. A disk that disappears is forgotten, and if it comes
back it starts a new baseline.

### Five minute buckets, at most one transaction every five minutes

The previous "Keep history on disk" setting stored nothing: the accumulator
cleared itself every five minutes without a single `INSERT`. Its table was also
keyed by container id, which changes on every update. Migration 011 recreates it
keyed by container name, the same reason as `container_watch`, and since it
never received a row, dropping it loses nothing.

Every bucket is written in a single transaction when the next one starts, plus
the partial bucket on shutdown, merged with an upsert if it comes back within
the same five minutes. Writing more often would wear the very SSD being watched
and wake the NAS disks. Totals and covered seconds are stored rather than
averages, so the mean of any range stays exact across gaps; the peak is the
highest sample within the bucket.

Without history, the last 24 hours live in memory and the interface says that
is where they come from.

### Start and stop markers on the disk chart

What found the biggest writer on the NAS was not a per-container figure but
stopping things and watching the disk drop. The chart now draws a marker every
time a container starts, stops, pauses or resumes, so a step in the line can be
matched with what changed just before without running the experiment by hand.

The events come from the daemon stream the panel already listens to, so no new
connection or polling. Only `start`, `die` (`died` on Podman), `pause` and
`unpause` are kept: healthchecks fire `exec_*` and `health_status` events
several times a minute and would bury everything. They are stored in the same
five minute batch as the buckets, never in a transaction of their own, because
a restart loop must not start writing to the SSD being watched. Markers closer
than a few pixels are drawn as one with a count, since a NAS boot starts dozens
of containers in the same second, and the response is capped at the 500 most
recent.

### Alerts on a sustained average, with a margin to recover

Like the watchdog: one alert when crossing the threshold and one on recovery,
with the state kept in `disk_alert_state` so a restart neither repeats nor
loses it. What is compared is the average over the last N minutes, not each
reading: the NAS has a 30 second cycle that a per-reading threshold would turn
into noise. Recovery needs to drop below 90% of the threshold, so a rate
hovering at the threshold does not alternate between alert and recovery.

### Per-disk configuration in its own table

TBW, terabytes already written, the per-disk threshold and the watched flag
live in `disk_devices`, not in the settings. The settings screen detects unsaved
changes by comparing primitive values, and a per-disk object would always look
modified. It also fits better among the sections that apply on change.

"Already written" carries the date it was entered: from then on, if history is
on, what is measured is added on top. DSM cannot read the wear of every SSD
(on the Lexar NS100 it reports `remain_life: -1`), so asking the user is the
only reliable source.

## Disk health: healthchecks and logging

On the NAS the measured cost of a healthcheck probe was about 0.2 MB of disk,
because dockerd rewrites the container state on every result. With 57 probes a
minute that is about 12 MB/min, 7% of what the SSD was writing, and it is the only
part a user can cut without touching the applications. The **Disk health** tab
shows every container's effective healthcheck, where it comes from (compose,
image, set on the container, disabled or none), what would be left if the
compose file stopped declaring it, and the logging driver with its rotation.

### Rules per image and per container, applied by writing the configuration

A rule is a target (healthcheck interval or off, logging driver and options),
stored per image (every tag of a repository) or per container. The container
rule wins. The rule itself changes nothing until it is applied, and applying
means writing it where it really lives:

- **Compose projects**: into the service in the YAML, through the same project
  file service that archives the previous version. Editing uses the `yaml`
  library's document model, so comments, quoting, flow lists and blank lines
  survive; indentation and whether lists are indented are detected from the
  file. A service using `extends`, a merge key (`<<`) or an alias for those keys
  is left alone and the reason is given, because the value could come from
  elsewhere. The file is validated with `docker compose config` before and after;
  if it no longer validates afterwards, the previous text is written back.
- **Standalone containers**: by recreating them through the API with the same
  image and without pulling. If the tag already points to a newer image, it
  refuses, because recreating would also update; the rule is then applied by
  the update itself, since updates of standalone containers now pass the
  container's rule into the recreation. A stopped container is recreated without
  being started.

### Recreating, not restarting

Docker cannot change the healthcheck or the log configuration of an existing
container, and a restart keeps the old one. So after saving, the running
containers affected are listed with a "Recreate now" button, which queues the
same `rm -s` + `up -d` service recreation the panel already had, or the API
recreation for standalone ones. "Later" leaves them marked as pending until the
next recreation or update.

### The image's test is copied into the compose file

Setting only `interval` in the compose file would be enough on Docker, which
merges a partial healthcheck field by field with the image's. Podman 5.4 does
not: it takes the image's healthcheck whole and the interval is lost, verified.
So when the service has no `test`, the image's test, timeout, retries and start
period are written too. The cost: if a later image changes its command, the
compose file keeps the old one, which is at least visible in the file.

### Two recreation bugs found on the way

- Recreating a standalone container dropped a healthcheck set on it and went
  back to the image's. The healthcheck is now carried over when it differs from
  the old image's, like `Cmd` and `Env`.
- The health gate after recreating looked at the image's healthcheck and waited
  at most 120 seconds. With the container's own interval of five minutes, the
  first probe never arrived in time and a good update was rolled back. It now
  reads the new container's healthcheck, and above 90 seconds it falls back to
  "still running and not restarting".

### Measuring a container's impact by pausing it

What found the biggest writer on the NAS was stopping things and watching the
disk. The panel can now do it: it pauses a container for 3 to 15 minutes and
compares the disk rate during the pause with the same length of time before. It
needs a 60 second sampling interval or less and enough data before, skips the
first 30 seconds of the pause (btrfs commits every 30 seconds) and only calls a
difference significant above twice the standard error of the baseline and above
1 MB/min. The probe is stored in `impact_probes`; if the app restarts mid-pause,
it resumes the container on start. It is only offered for containers, because
DSM packages cannot be paused without root.

### DSM packages on the chart

Package starts and stops are read from `/proc/<pid>/cgroup`, readable without
privileges: the top-level `*.slice` other than the system ones, or a
`pkg-<Name>-*.service` unit. A package only counts as stopped after two
consecutive readings without processes, so a package spawning short tasks does
not flicker. The CPU time a process spends waiting for I/O
(`delayacct_blkio_ticks`) was ruled out as a ranking: on the NAS almost all of it
falls on kernel journal threads (`jbd2`, `btrfs-transacti`), not on whoever asks
for the fsync.

### Read-only reports

Swap writes come from `/proc/vmstat`, volume mount options from
`/proc/1/mountinfo` of the host and log volume from `docker logs --since`. None
of them changes anything: atime and commit are set in DSM, and log bytes are
text, not disk cost.


## Compose gets the registry credentials through a temporary `DOCKER_CONFIG`

The credentials stored under Settings reached the Engine API pulls (`X-Registry-Auth`) but not `docker compose`: the CLI runs with a minimal environment (`HOME=/tmp`, no Docker config), so updating a Compose project whose image is private failed with "unauthorized" while "Test connection" said the credentials were fine. A `docker login` on the host does not help either, because the CLI runs inside this container.

Before each Compose command a `config.json` with the stored `auths` is written to a fresh `mkdtemp` folder (mode `0700`, file `0600`) and passed as `DOCKER_CONFIG`; it is removed in a `finally`, also when the command fails. `DOCKER_CONFIG` is set after the user's launch variables, so they cannot redirect it. Docker Hub is stored under `https://index.docker.io/v1/`, the key the CLI looks for.

Pulling through the Engine API first and then running `up` was discarded: it would duplicate the image resolution Compose already does (profiles, `include`, `extends`, interpolated tags) and still fail for anything Compose pulls on its own.

# Limits

What sluice can limit, what a client sees when it does, and how to size
each limit for Adhal. Every limit is off unless set, so sluice with none
behaves as Pear's relay does. The numbers come from Adhal's
[RELAY-HOSTS.md](https://github.com/khartig/adhal/blob/main/docs/RELAY-HOSTS.md)
§2 and §4, and the trials it cites.

## The limits

| Option | What it limits | How |
| --- | --- | --- |
| `--max-pairing-bytes <size>` | What one pairing carries, both legs together | Each relay-side leg's `bytesReceived`, polled every 100 ms. Past the cap, both legs are destroyed |
| `--max-pairing-time <time>` | How long one pairing lasts, from its match | A timer, then both legs destroyed |
| `--max-sessions-per-ip <n>` | Open sessions from one address | hyperdht's `firewall` hook refuses the next |
| `--ip-rate <n>/<time>` | New sessions from one address: a burst of `n`, which refills over `time` | The `firewall` hook. A session's pairings past its first draw on it too |
| `--max-pairings-per-ip <n>` | Pairings going at once with a leg from one address | Checked at the match. One over is destroyed at once. A pairing whose two legs share an address counts once there |
| `--allow-ip <cidr,...>` | Which addresses may connect at all | The `firewall` hook |

Sizes take bytes, or `kB`, `MB`, `GB`, `TB` (powers of 1000) or `KiB`,
`MiB`, `GiB`, `TiB` (powers of 1024). Times take seconds, or `s`, `m`, `h`.

A session is one client's control connection to the relay. hyperdht opens
one per relay dial and asks for one pairing on it. So, for an honest
client, sessions and pair requests are the same count. That is why the
rate also counts a session's second and later pairings: without that, one
session could stand in for many.

## What a client sees

- **Refused at the firewall:** its dial to the relay fails, after about 4
  s, with `PEER_CONNECTION_FAILED`. Adhal counts it as one of its 32
  relay dials and tries again later.
- **Cut, by a pairing limit:** nothing at first. Destroying a relay-side
  leg sends the client nothing, and neither does closing its session
  (blind-relay 1.6.1, hyperdht 6.36.0). A client finds out when its own
  timeouts fire: about 13 s with data in flight (`ETIMEDOUT` from UDX),
  longer for an idle one. Adhal's test relay cuts the same way, and
  Adhal's gate 5 tests what follows. Both CLIs say the connection went
  through a relay, which can end a connection on a limit of its own. A
  file sent again with a new code, into the same folder, resumes from
  the last 1 MiB boundary the receiver kept. `test/adhal.test.js` checks
  this against sluice with Adhal's own CLIs.
- **Why:** no client is told. Neither blind-relay nor hyperdht has a way
  to send a reason, so the operator has to tell the group what the
  limits are.

## Sizing for Adhal

What a host has to allow for (RELAY-HOSTS §2):

- Adhal uses a relay only after a hole punch fails, so most drops never
  reach it.
- Every connection brings a fresh token, and every drop a fresh client
  key. A host can't group connections by drop, or allowlist users by key.
  Limits per address are the only ones that hold.
- A drop makes at most 32 relay dials from each side that names the
  relay (`MAX_RELAY_ATTEMPTS`). Each dial is one session and one pair
  request from each end's address.
- hyperdht's client gives up on a pairing after 15 s.
- A drop the relay cuts can resume.

### `--max-pairing-bytes`: about twice the largest file

Retransmits pass through the relay. A 10 MB drop's pairing carried 8.8 to
21.3 MB, both legs together, median 11.2 to 11.3 MB (2026-11-27, 2026-11-27
evening, 2026-12-01). So allow about twice the largest file the group
wants to send, plus a margin: `25MB` for 10 MB files. A cap that's too
tight cuts off drops on a lossy path that would have finished.

The cap is checked every 100 ms, so a pairing can pass it by up to that
long's worth of traffic: about 80 kB at the 0.8 MB/s measured.

### `--max-pairing-time`: from the slowest transfer to allow

Relayed throughput measured about 0.72 to 1.07 MB/s (transfer medians,
four runs). At 0.8 MB/s a 10 GB file takes about 3.5 hours. But the
slowest pairing measured lasted 92.5 s for a 10 MB drop, about 0.11 MB/s.
So size the cap from the largest file and a slow path, not the median:
largest file ÷ 0.1 MB/s covers everything measured. The byte cap is the
one that bounds bytes. This one mostly frees slots held by pairings that
sit idle.

### `--ip-rate`: Adhal's bound, per address

A host can't tell which drop a session belongs to, so the burst has to
fit Adhal's bound per address, not the typical drop:

- One end's address sees one session per relay dial, whichever side
  dialed. That's up to **32** per drop when one side names the relay, and
  **64** when both do.
- **128** when both ends of the drop share the address, as two machines
  behind one VPN exit did on 2026-11-04.
- An address many people share (a VPN exit, carrier NAT) needs that
  times the drops they'd run at once.

The typical figure is far lower, and it has changed. Before Adhal's
`waitForOwnPunch` fix, failed drops made 20 to 22 dials, and one drop
made 18 pairings (2026-11-13, 2026-11-24, 2026-11-27). Since the fix, the
one run measured made 1 per drop (2026-12-01). The bound is what stays
true. The worst drop measured spread 22 dials over 225 s, so refilling
over 10 minutes lets a drop that keeps failing go on dialing, while an
address that opens hundreds of sessions in a burst gets refused:
`--ip-rate 128/10m` for one drop at a time per address, and multiples of
it for shared addresses.

### `--max-sessions-per-ip` and `--max-pairings-per-ip`

Each machine held at most one session at a time in every run measured.
A session lasts about as long as its pairing, up to about 92 s. One that
never matches lasts 15 s, until hyperdht's client gives up. Allow for
several drops behind one shared address, both ends of each, and dials
that overlap: `--max-sessions-per-ip 32` and `--max-pairings-per-ip 16`
leave room for that. A pairing whose two legs share the address counts
once against `--max-pairings-per-ip`, so a drop between two machines
behind one VPN exit costs that address one pairing, not two.

### `--allow-ip`

Only by address: client keys are fresh for every drop. VPN exits and
carrier NAT give a member addresses that change and are shared with
strangers, so an allowlist suits a group whose members connect from
fixed addresses. It doesn't suit one that roams.

### An example

A group sending files up to 1 GB, a few drops at a time, some members
behind one VPN:

```sh
sluice --max-pairing-bytes 2.2GB --max-pairing-time 3h \
  --max-sessions-per-ip 32 --max-pairings-per-ip 16 --ip-rate 256/10m
```

## What sluice does not do

- **Throughput shaping.** blind-relay forwards inside udx-native, where
  JavaScript never sees a byte. Shaping needs the operating system's
  traffic control.
- **Caps per token or per client key.** Both are fresh for each
  connection or drop, so a client gets around them by dialing again.
- **Keep anything.** The counts behind every limit are in memory only.
  An address is forgotten once it has no session or pairing and its rate
  bucket has refilled. With the pairing log on, each pairing a limit cut
  says so (`cut`), and refusals are summed into a `refusals` record each
  minute ([PAIRING-LOG.md](PAIRING-LOG.md)).
- **Bound Adhal's own use.** Adhal caps its dials, refuses a sender that
  sends more than it declared, and times out a peer that stalls
  ([THREAT-MODEL.md](https://github.com/khartig/adhal/blob/main/docs/THREAT-MODEL.md)
  §8, gate 5). sluice relies on none of that, because a client doesn't
  have to be Adhal.

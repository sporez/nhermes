# Gateway history measurements

Automated on 2026-12-31 with Node 24.21.0, the pinned Pi release, temporary SQLite files and a faux model.
All times below are milliseconds. They compare `bfa62cb` with the gateway changes in this tree. They include
storage, projection and response shaping where applicable. They exclude the network, client rendering and real
model latency. These are observations from a shared development machine, with some test runs overlapping.
Small differences can be noise.

## Reproduce

Run from the repository root with dependencies installed. The two scripts only use synthetic data. To run
the baseline, extract `git archive bfa62cb` into an empty temporary directory, make the same dependencies
available there and copy these two scripts into its `test` directory. Run the same commands there. Separate
the chat and room runs to limit peak memory when the baseline builds an entire chat for every request.

```sh
node --max-old-space-size=896 test/history-bench.ts --chats 100 10000 100000
node --max-old-space-size=896 test/history-bench.ts --writes 100 10000 100000
node test/history-bench.ts --catalog-rooms 100 10000 100000
node test/search-bench.ts 100000
```

The scripts report the median of five calls, except for a first request, reopen, bulk insert or build,
which each run once. Reopen closes the gateway and opens the same files in the same process. The operating
system can still cache pages. A fresh import registered after startup deliberately has no history index.
The benchmark also discards and rebuilds its pointers to time the build alone.

## Direct chats

The harness writes a user entry, answer and run record per turn, a tool call and result every 100 turns,
and a delayed correction for the turn just before the halfway cursor. Each jump checks that correction.
The page size is 100. The subscription takes the snapshot path with a stub socket.

Each cell shows before → now in milliseconds. The baseline did not have a separate pointer index.

| Operation | 100 turns | 10,000 turns | 100,000 turns |
| --- | ---: | ---: | ---: |
| Newest page | 2.468 → 2.614 | 140.780 → 2.355 | 1614.808 → 1.996 |
| Subscribe | 3.133 → 3.079 | 143.104 → 2.799 | 1550.189 → 2.590 |
| First halfway jump after reopen | 5.451 → 5.528 | 183.909 → 5.259 | 1952.401 → 5.411 |
| Warm halfway jump | 2.445 → 2.023 | 152.388 → 3.011 | 1657.810 → 2.352 |
| First tool in the chat | 2.966 → 1.060 | 156.587 → 0.891 | 1524.018 → 0.814 |
| Suggestion with faux response | 4.708 → 5.205 | 145.203 → 24.627 | 1679.884 → 19.011 |
| Cached suggestion | 2.226 → 0.553 | 131.720 → 0.472 | 1570.499 → 0.381 |
| First halfway jump on a fresh import | 10.979 → 14.265 | 143.755 → 159.301 | 1601.823 → 1433.506 |
| Build sparse pointers alone | — → 2.173 | — → 132.975 | — → 1379.341 |
| Reopen with indexes ready | 16.224 → 16.715 | 34.262 → 17.188 | 152.236 → 17.028 |

The newest page reads backward from the end even on an unindexed chat. An arbitrary older cursor needs to
account for later run records. Pi exposes visible entry ranges but no lookup by the turn named in a custom
record. An imported chat therefore needs a one-time scan. This can cost more than scanning just the newer
half once. A previous paging-only experiment on this fixture needed 600 ms on the first jump after
reopening because it discarded the index on shutdown. The persisted index moves that work to one
resumable build. A jump during the build waits for
that chat. Normal runs advance it even when no one is following. A lookup also checks the checkpoint and
any new entries. The gateway starts serving without waiting for every chat to finish backfilling.

Page work depends on the entries around a page, including individual tool runs and the distance to a user
message. Long stretches of notices or a single large turn can still be expensive. The suggestion prompt
keeps the opening, clipped recent messages and most recent usable summary. Its first request can read many
turns with very little text. The cached path still validates the latest turn. A tool lookup projects the
matching turn and checks actual call ids, including repeated ids and calls replaced by cards.

## Transcript search and responsiveness

These measurements use the same chat fixtures. A notice advances the entry checkpoints without adding an FTS
message. The separate `--writes` run appends a user message, an answer and a run record in one Durable commit,
updates the indexes and checks both new messages. Neither write benchmark includes a model invocation.
Search calls here use the default per-chat limit of three.

| Operation | 100 turns | 10,000 turns | 100,000 turns |
| --- | ---: | ---: | ---: |
| Build message index | 13.132 → 8.477 | 1063.578 → 704.584 | 13127.219 → 7099.886 |
| Append one notice and update indexes | 3.633 → 2.310 | 141.738 → 1.692 | 1365.795 → 1.379 |
| Append a user/answer pair and update indexes | 3.686 → 2.635 | 132.410 → 1.530 | 1441.696 → 1.193 |
| Rare term | 0.660 → 0.784 | 0.565 → 0.750 | 0.750 → 0.858 |
| Missing term | 0.411 → 0.433 | 0.436 → 0.464 | 0.415 → 0.381 |
| Term in every question | 1.983 → 1.073 | 108.902 → 31.811 | 1137.112 → 304.069 |

The separate search benchmark seeds 200,000 indexed messages in one chat. It requests 30 results with a
per-chat cap of 30. Each sample queues a `setImmediate` just before the search and times both the search
and the callback from that point. This measures whether unrelated work can run while ranking proceeds.

| Query | Search before | Search now | Callback before | Callback now |
| --- | ---: | ---: | ---: | ---: |
| First rare match, including worker launch | 2.04 | 154.57 | 14.33 | 20.05 |
| Warm rare match | 0.85 | 1.33 | 0.95 | 0.30 |
| Warm 100,000 matches | 596.04 | 446.25 | 596.20 | 0.27 |

Exact ranking still costs time proportional to the matches and may need more than one pass to satisfy
per-chat limits. One read-only worker serializes file-backed searches. A slow search can delay another
search. At most 32 are admitted together. In-memory databases rank synchronously. Refreshing the index
still checks the session catalogue on the writer, catches up stale transcripts in batches and can delay
the requesting search. A legacy transcript checkpoint requires rebuilding the index for that chat once.
Warm queries above have a current index.

Search covers the first 50,000 trimmed characters. Full recall for project excerpts and exact chat reads
still walks the stored messages and fetches the original redacted text for trimmed or clipped entries.
A missing quote or a search for a human prompt in an automated chat can still exhaust history. Uncached
usage analytics still reads the full transcript.

## Rooms and the session catalogue

The room fixture seeds 100,000 user messages, the oldest in a separate thread. It measures the driver
when idle, planning after another user message, notification lookup for one discussion without external
delivery, and reading a thread including the initial rollups. The catalogue has 100,000 sessions across
ten profiles with roughly 155-character previews. Every seventh session is archived, every 117th pinned
and every thousandth contains `needle`. The page has 50 rows and an exact total.

| Operation | Before | Now |
| --- | ---: | ---: |
| Idle room driver | 496.08 | 0.11 |
| Plan pending discussion | 463.38 | 0.36 |
| Look up replies for notification | 398.48 | 0.12 |
| Initial 100 display items in the main thread | unavailable | 0.56 |
| Initial page in the oldest, one-message thread | unavailable | 0.14 |
| Recent sessions | 197.70 | 6.39 |
| Selective catalogue search | 216.86 | 1.40 |
| Absent catalogue search | 238.30 | 0.45 |
| Broad catalogue search for `Conver` | 203.91 | 44.93 |
| Append one settled activity event | 0.031 | 0.057 |
| Edit one preview and activity time | 0.054 | 0.232 |
| Bulk insert room fixture | 457 | 4,569 |
| Bulk insert catalogue fixture | 792 | 9,905 |

Initial room snapshots include every thread with messages and all open turns. Their cost grows with those
counts. Older pages omit both. Sequence replay remains available for gaps. The catalogue keeps the original
`LIKE` check for every candidate, including wildcards. Short or broad queries can scan the whole catalogue.
Exact counts and deep offsets also have a cost. With only 100 rows, broad search took 0.77 ms before and
1.13 ms now.

The extra indexes and transactional updates make writes more expensive. A separate upgrade check opened
synthetic schema 38 files with schema 41. The synchronous migrations took about 4 ms empty, 642 ms for
100,000 room events alone and 1,188 ms for 100,000 catalogue rows alone, with about 4.8 and 7.3 MiB of
file growth respectively. Those files had no indexed chat messages. The separate transcript builds above
use Pi's public API after startup. No live database was measured.

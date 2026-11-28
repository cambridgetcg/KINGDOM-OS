---
name: "stage-replica-clearance"
description: "Run an offline, non-publishing 9-test clearance pre-flight and dry-run transport-hints/v1 check for one finished, perpetually licensed candidate file under publications/replicas/README.md and IRREVERSIBLE-COPIES.md, emitting a draft clearance packet and KARMA receipt without publishing or merging. Do not use for live ongoing drafts, private files, participant-authored withdrawable material, pickle weights, or automated publication."
---

# Stage Replica Clearance

Prepare one private, non-publishing clearance packet for a single exact file
(named by byte count and SHA-256) before the estate owner decides whether to
create an irreversible replica such as a `transport-hints/v1` torrent
descriptor or a byte-archive upload.

## Non-negotiable boundaries

- **Exact single file only:** evaluate one finished file (and an optional
  paired `notices_file`), never a repository, tree, mutable branch, or live
  ongoing-script room.
- **SHA-256 is the only authority:** torrent identifiers (`pieces_root`,
  `btih`, `btmh`) are reproducible transport hints only and never replace the
  home authority SHA-256.
- **Nine tests, fail closed:** any missing or unanswerable test among the nine
  tests in `publications/replicas/README.md` (`rights`, `notices`, `finished`,
  `no_personal_or_withdrawable`, `not_private`, `no_other_custodian`,
  `home_gate`, `inert_format`, `content_gate`) stops clearance immediately.
- **Inert formats only:** allow plain text, tar, reviewed `.tgz`,
  `safetensors`, `GGUF`, or external-data-checked `ONNX`; refuse pickle and any
  format that executes code when opened.
- **No BitTorrent clients on estate Macs (D3):** dry-run hashing uses only the
  network-free builder (`bin/build-transport-hints.ts`); real client rehearsals
  run solely on GitHub-hosted runners under manual owner dispatch.
- **Owner gate (Section 5):** no agent merges a clearance record, lowers HALT,
  freezes `single-file-hybrid/1`, or dispatches a publication.

## Procedure

1. Verify local HALT and, where online verification is separately authorized,
   hosted D17 HALT (`cambridgetcg/KINGDOM-OS@main:HALT` must return HTTP 404;
   any 200 or unreadable status fails closed) and `immutable-releases: false`.
2. Compute exact byte count and SHA-256 of the candidate file locally without
   printing or publishing its name or digest to any public channel.
3. Evaluate all nine tests from `publications/replicas/README.md`, recording who
   answered, date, and basis; stop on the first `no` or `unknown`.
4. If the replica kind is `torrent-descriptor`, run a local network-free dry
   build to compute `descriptor_sha256` and confirm `recall: "none"` while
   keeping `published: false` and confirming `builder_crosscheck` status.
5. Present the candidate, all nine answers, the pinned notice
   (`kingdom.irreversible-copies/1`), and a verifiable `kingdom.karma/0.1`
   receipt privately to the owner for an in-person decision.

## What this skill does not establish

- A passing pre-flight is not legal advice, a licence grant, a merged clearance
  record, a profile freeze, or authorization to publish.
- Silence, refusal, or deferral is a complete answer; never re-raise a refused
  file unless the owner asks.

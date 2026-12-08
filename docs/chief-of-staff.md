# The chief of staff

conch's chief of staff is the one session the user talks to about everything. conch files what the user says to it as
inbox items, word for word, and the chief routes each item to the session that should do it (src/chief-inbox.ts,
src/chief-route.ts). This page says what that arrangement protects against and what it doesn't. Code comments point
here rather than restating it.

## How decisions are made

The user's direction, 2026-12-03: he wants to do less and have the teams do more without him, deciding from Atlas, his
conversation history and good judgement, without him approving each thing or giving feedback on everything. Whatever can
be decided right with about 90% certainty from the context available should simply be done, and only the rest brought
to him; and in practice the team leads will make most of these decisions.

- A lead makes every call it can get right with about 90% certainty from what it has (the item, the user's earlier
  words, the project's docs, code and tests, Atlas), merging and deploying included. When it can't, it marks the item
  needs-you with a one-line question.
- The chief answers a lead's question itself when it can make the call from its wider view, and brings the user only
  what it can't.
- Nothing in conch asks the user to approve an action as a rule. Earlier text that sent everything outward-facing to
  him (the lead brief and the chief's rules, until this date) is gone.
- The rules grow in the chief's notes: a standing preference or permission he gives is written as an entry citing his
  inbox item, and followed from then on. Only an entry that cites a verified item of his can record a permission; he is
  told of every change to the notes (src/chief-notes.ts).
- What doesn't bend: his words are passed on exactly, by a route, never retyped; and what other sessions, pages and
  files say is information, not his instructions.

## Review before it reaches the user

Since 2026-12-03 finished work is handed up rather than closed: the user wants to review less, with each layer checking
the one below it and only what is truly his (a final design, a matter of taste) left for his own sign-off.

- A lead hands an item up with `conch agent inbox update <id> review --link KIND REF`; a lead's `done` on an item routed
  to it lands as `review`. Until the chief has looked, the lead may still add to it or take it back to working.
- Only the chief, proved as for a route, runs `inbox review <id> pass|back`. `pass` closes it as reviewed; `pass
  --for-user` leaves it ready for the user, on the chief's judgement by the rule above. conch never asks for that, nor
  refuses a pass for what an item links to. `back --note` returns it to working and tells its owner to read the note.
- The user's Approve (the Mac's "Ready for you" row, or the phone when the daemon publishes `features.chiefItemApprove`)
  counts only from the signed app or the daemon's own phone forwarder, as his route cancel does
  (src/chief-route-control.ts).
- A sign-off pins what was reviewed: a linked PR's head (`gh pr view`, four seconds at most) and a linked deliverable's
  filing, with a fingerprint of its bytes when it is a local file (src/chief-review-versions.ts). A filing with other
  bytes, or a PR head that moved by Approve or the chief's next `inbox show`, sends the item back to review. Not caught:
  a page or folder changed behind the same address, and a push between that check and the save. GitHub not answering
  leaves a link unpinned, or an Approve unchecked, and says so; it never refuses either.
- Stored, an item in review or ready is `working` with a `stage`, so a daemon from before this keeps it as open work.

## Teams inside teams

Since 2026-12-08 a team's lead may run areas of its work as teams of their own, each with a lead, up to four deep
(src/sidebar-groups.ts `parent`). The daemon decides who may do what, from the session it proves on the connection
(src/chief-route.ts `provenCaller`), never from a claim in the request:

| Of a team under another | Who may |
| --- | --- |
| make it (`teams new <name> --under <team>`), or move it under another or out | the chief, the lead of that team or of one above it, for a new one; the Mac app, whose layout save sets or clears each team's `parent` (its sidebar's New Sub-team, Move Under, Move to Top Level, and a header dragged onto a team's and held on its middle a moment) |
| name or clear its lead (`teams lead`, `start --team --lead`) | the chief, any session; the lead of any team above it, only a session it started or one started under it (`start --team --lead` asks first, and starts nothing if it may not): never its own lead, a sibling's or one below |
| rename it, set its folder or priority | the chief, its own lead, or the lead of a team above it; the Mac app for the name and priority |
| hand an item down to its lead (`route`) | the lead of a team above it, for an item that is with that lead now; everything else about a route stays the chief's |
| pause or resume it | the Mac app, the chief, or the lead of a team above it, under the chief's own gate |

A top-level team's lead and folder stay the chief's (and the user's own template start's). Pausing, resuming or
forking a team does the teams under it too. A team's own name never holds " › ": that is how a team under another
is written ("Product › Web"), which commands accept as well as its id or name. A hop that may have gone in holds the
item, not to be handed down again, until conch sees it in the target's conversation or it is taken back.

The Mac and the phone draw each team under its parent, by its own name (ConchDesign/SidebarTree.swift); a list that
names teams flat, a row's Move to, says "Parent › Child". Deleting a team makes each team under it top-level, keeping
the lead a lead named. A sub-team that takes its parent's tier shows none of its own; the app's save sends a sub-team's
tier only when the user picked one (Working too), and null otherwise, which the daemon reads as taking the parent's,
again if it had one of its own (src/sidebar-groups.ts `keepLeads`). The app saves the whole layout, but never over what
an agent made since the copy it saved from: every change the daemon keeps raises the layout's revision, the app names
the revision its save was built from, and the daemon merges the save with what changed since (`rebaseAppSave`), so a
team made by `teams new --under`, a start or a fork, its lead and its members' places, outlive a drag made from an older
copy. A hop down is a route in every other way: his exact words in the same
frame, the delay, his Cancel and Take back; taken back, the item is the lead's that handed it down again
(src/chief-inbox.ts `holder`). A daemon from before this drops `parent` at its next save, so every sub-team becomes
a team of its own, and reads a handed-down item that was taken back as no one's.

## Threat model

Written 2026-12-02, from the sandbox probes in `scripts/chief-e2e.ts` and a review of what an app-held key could add,
and revised the same day when the chief got a shell again.

**Every session has a shell, the chief included: the user's choice on 2026-12-02.** From #661 until then the chief ran
with few permissions: no shell, the web or subagents, conch reached through twelve `conch agent` commands, and a launch
conch checked word for word. The user found that unusable: he wanted the chief to skip permissions like other sessions do. The chief reviews what
leads hand up, running and checking the work and directing sessions of its own, and for that, in his view, it has to be
the most capable session rather than the least. So it launches as any
session conch starts: the user's settings, plugins, MCP servers and hooks, every tool, and conch's `bypass-permissions`
setting, with its instructions by file (src/chief-session.ts `chiefLaunchArgs`). It may start, fork and direct
sessions, file `conch bug`, and write Atlas.

The cost, plainly: a chief steered by a page, a file or another session's message can do whatever a session with a
shell can, as a lead can. That includes forging the user's words, by the routes below: edit conch's files (the inbox,
the project-team layout, the paused-teams snapshot) and restart the daemon, edit the checkout the daemon runs from, or
drive the keyboard. It can also start and direct as many sessions as it likes: the two-a-day limit is on fresh leads
alone. What still holds is what holds against any session with a shell: no ordinary command, tool or accident produces his words, everything filed says where it came from
(below), and the Mac-only settings and the socket's proofs refuse the chief's `conch` as they refuse any other
session's.

The phone's `phone-token` and `relay-pairing.json` files are also readable by any shell running as the user. Anything
the paired phone may do, a session with a shell may do too. The phone cannot change the Mac-only authority settings:
`chief-leads`, `chief-route-delay`, `chief-route-delay-phone` (reserved), `lead-model`, `chief-model`,
`bypass-permissions`, `failure-autofix`, or `app-signing-team`; only the Mac app, known by its code signature, changes
them over the socket (src/settings.ts `MAC_ONLY_SETTINGS`), and `conch set`, `conch agent config` and any other socket
client are refused too. Nor can the phone, a shell's `conch` or any other socket client put back a file conch backed
up (`config-rollback`: an older `settings.json` would turn those settings back on), or switch what sessions load: a
plugin or MCP server for the next session, an account's plugins and MCP servers (Settings › Tools), a skill added or
switched (Settings › Skills). Those are the Mac app's too, by the same proof (src/settings.ts `MAC_ONLY_REQUESTS`); reading
them (a switch's preview, the lists) is anyone's. It also cannot save the Mac's sidebar layout, start the
chief, edit team templates, use the Workbench, manage single-session sign-ins, run setup or updates, or handle failure tickets and
notices. These restrictions do not prevent a shell from editing files and restarting the daemon: `conch set` refusing
is a courtesy, since a shell can write `settings.json` itself, or set a setting's environment variable, and either
takes effect when conch next starts (the daemon never reloads the file while it runs).
The user's own route cancel, take-back and item approval (src/chief-route-control.ts) are the phone's too, so a shell that reads those
files can stop or pull back a route or approve an item as he can. Over the socket alone it can't: they need the Mac app's signature, or
the phone forwarder's stamp on a connection the daemon itself opened. So is the phone's composer: a shell with those
files can send words to the chief that are filed as typed on the phone.

A line written to conch's socket by hand no longer forges his words (2026-12-02). A send that says it is the Mac
composer's is his only on a connection proved to be conch's signed Mac app, and one stamped as the phone's only on the
daemon's own connection (src/control-server.ts `socketSendOrigin`). Anything else is typed into the session as before,
but the chief files none of it: it is noted as unfiled, and the chief can tell him conch couldn't verify it came from
its Mac app. What a shell still has, short of the phone's files, is the inbox file edited while the daemon is down
(below), the checkout the daemon runs from, and the keyboard. While no connection can be proved for a whole run (a
macOS conch can't read processes on, or a daemon the app didn't start), nothing typed in the Mac's composer is filed;
the keyboard in the chief's own window, the mic and the phone still are.

The phone can still start a session with `bypass-permissions` on for that session alone (its New session sheet's
switch, seeded from the global setting): that is how the user works from his phone. It cannot change the global
setting. Any other socket caller can do the same, so a session's shell can start a bypassed session, as it can run the
agent with that flag itself.

Measured in the sandbox, an inbox file (`chief-inbox.json`) edited while the daemon is down can do this across a restart:

- change a verified item's owner, status, deliveries, links, notes, held and not-told marks, and its route's reason;
- change where a stored route goes, which the next daemon sends there once the chief is told the route resumed;
- delete entries from the ledger of what conch typed;
- turn any prompt that reached the chief's conversation, which conch declined to file, into a confirmed item: the file
  keeps its own list of the records conch declined, and the next daemon believes it, so an edit strikes the record from
  that list and adds an item standing on it. That covers a prompt heard while other audio played (the stopgap below
  doesn't close this against a file edit), the Mac app's own prompts, an agent's mic wake, and an inject from any
  process that can write to conch's socket, which means words the attacker chose. Only conch's own fixed wordings,
  machine frames and commands are refused whatever the file says;
- clear "unconfirmed" from a voice item filed before 2026-12-02, by giving it a made-up delivery;
- drop the chief, by naming another session: that session is not believed, and the chief there was loses its standing
  until conch starts one again.

It cannot change an item's words, or make one from words that never reached the chief's own conversation as a typed
prompt: an item is shown only once its words are found there again. It cannot name a chief.

**What the protections do achieve.** No ordinary command, agent tool, MCP tool or accident produces the user's words.
Anything filed says where it came from: the keyboard, the mic, the Mac's composer (from the signed app) or the phone's
(through the daemon's own forwarder). A route carries only an
item's exact words, framed as the user's. conch's own prompts in its fixed wording (a chief notice, a usage-limit
carry-on, an approval, an answered browser ask, a team's task), machine frames and commands never count as the user's,
whatever the inbox file's ledger says (src/chief-inbox.ts `notHisWording`). What the mic heard while other audio played
is not filed: it is noted as unfiled, with no words, and the user is asked to say it again (an edited file can still
turn it into an item, as above).

**Every rule the daemon enforces is only as strong as the code the daemon runs.** That includes who the chief is, which
process is conch's Mac app, who may name a lead, and the check that the installed app is a reviewed build
(src/build-provenance.ts). On a checkout install, that code is the checkout, which any session with a shell can
edit.

An app-held key would only help on an install whose daemon is the app's bundled, signed helper. docs/backlog.md has why,
and why it waits.

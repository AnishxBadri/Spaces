# Simulation

`pnpm sim` boots the built app with its worker and plays a fund's first weeks through it in a real browser. Every outside service is a fake inside the repo, so a run needs no keys, no accounts and no internet. It is the same run on a laptop and in a cloud session.

The unit suites check a function against its contract. This checks that the pieces meet: mail arrives, the Gmail plugin syncs it, the worker extracts the deck, the record shows it, a teammate cannot read it. Most of what it has found so far sits between two parts that each pass their own tests.

## Running it

```
docker compose -f docker-compose.dev.yml up -d   # or any Postgres with pgvector on DATABASE_URL
pnpm sim                                          # builds the app and plugins, then runs every journey
```

One journey, with the build already current:

```
cd apps/e2e && pnpm exec playwright test -c playwright.sim.config.ts sim/feeds.spec.ts
```

- A run makes its own database, `spaces_e2e_<pid>_sim`, and drops it at the end. It checks that the dev and unit-suite databases hold the rows they held before.
- `SIM_FUND_DEALS=120` shrinks the fund's export for a quick run. Unset, the import is the full 2,141 deals.
- Two runs at once need `--output <another folder>`. Playwright empties `test-results/sim` when a run starts.
- The whole suite takes about seven minutes on a laptop at full size, and under five with `SIM_FUND_DEALS=300`.

## The pieces

**The world file.** `SPACES_FAKE_WORLD` names a JSONL file, one event per line: a message delivered, a calendar event put, a recording finished, a Drive file renamed, a page published. A line may carry `at`, and applies once that instant has passed. The web process and the worker read the same file, so they hold the same mailbox and the same Drive. A journey appends lines, then runs the job that would have come due. The schema is `packages/sdk/src/testing/fake-world.ts`.

**The fakes.** `SPACES_FAKE_PROVIDERS=1` is the one switch, as it was before.

| Outside service | What answers                                                                |
| --------------- | --------------------------------------------------------------------------- |
| Gmail           | the fake mailbox; it also keeps what the app sends                          |
| Google Calendar | the fake calendar                                                           |
| Google Drive    | the fake Drive, including its change feed                                   |
| Granola, Fathom | the fake recorders, one key per member                                      |
| Apollo, Exa     | a recorded cassette beside the plugin, or a world `http` line when one fits |
| The web         | world `web` lines; any other address is a 404                               |
| Models          | the stand-in server, `apps/web/src/test/stand-in-model-server.ts`           |

The web row matters most. The URL guard still refuses what it refuses live, then reads the page from the world file. A feed poll, a website read and a clipped article never leave the machine.

**The stand-in model.** A small server that speaks the Anthropic, OpenAI and Ollama wire formats. Chat answers come from an ordered rule list a journey sets. Embeddings hash words into a vector, so texts that share words sit near each other. It records every request, so a journey can assert what the app sent to a model.

**The harness.** `apps/e2e/harness/sim-setup.ts` starts everything, `sim.ts` installs the plugins and runs jobs, `fixtures.ts` gives a journey its `sim` object. The package imports nothing from the workspace. It copies built files, writes SQL and drives the browser.

**The fund.** `apps/e2e/harness/fund.ts` generates Northlight Ventures, an invented deep-tech fund. Its shape follows a real tracker export of the same size, and none of its content does. It has 2,141 deals over three years, two thirds of them rejected. Eight people own them, and two of those carry two thirds. Sector labels were typed by hand, so there are 155 spellings that belong in twelve spaces. Stages and sources use the old tool's names, dates are day-first, and a second sheet of bare startup names overlaps the first. Its three years end on the day of the run, so the newest deals are days old whenever it is built. The same seed gives the same counts, so the file can say what a page should count.

**The story.** `apps/e2e/harness/story.ts` writes what happened on every deal, once, and everything else is printed from it.

- A space comes first: its thesis, five criteria, a glossary and the trade publication that covers it.
- A company's facts are drawn against its space. A deal the fund passed on fails one criterion, and its close reason is that criterion's sentence.
- Each deal gets its path: who wrote in, who took the call, what was said, what was asked for next, each stage and its day. The path ends at the stage the export gives the deal.
- Depth follows attention. Most rejected deals are an arrival and a pass. A deal in diligence has two meetings, a customer called, a Drive folder and a memo.
- The mail, the calendar, the recordings, the Drive folders, the notes, the tasks, the memos and the feed items are printed from that one account, so they cannot disagree.

`checkStory` lists every way the story contradicts itself: a meeting with somebody who is not on the deal, a task due before what raised it, anything dated after a deal closed, a pass whose facts do not fail its criterion. The story journey's first test asserts the list is empty. At full size the story holds about 2,700 emails, 550 meetings, 126 files in 42 folders, 226 tasks and 38 memos.

The day of the run is the day the fund moves in. Before it, only an export, a mailbox, a calendar, a recorder and a Drive can hold history. A note, a task and a memo are written in the app, so the story dates them on that day and has them look back.

## Journeys

| Journey    | What it proves                                                                                                                                                                                                                                                                   |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ai         | a model and embeddings set up in Settings summarise an email, embed a deck, find it by meaning and answer in Ask                                                                                                                                                                 |
| drive      | a folder linked to a company brings its files and their text; a file added, renamed and deleted is followed                                                                                                                                                                      |
| email      | a founder's email makes the company and the person, and its deck is extracted and private                                                                                                                                                                                        |
| enrichment | Enrich asks Apollo, fills the record, spends one credit, and a second press spends none                                                                                                                                                                                          |
| fathom     | a Fathom recording joins the calendar's meeting by time and attendees                                                                                                                                                                                                            |
| feeds      | a site's address becomes a feed, and a later headline arrives at the next poll                                                                                                                                                                                                   |
| fund       | seven people join by invite, twelve spaces are made, the export goes in as companies, people and deals, then a second sheet of bare names                                                                                                                                        |
| mcp        | an assistant on a token reads, offers a memory that waits in Review, writes a task; a read-only token writes nothing                                                                                                                                                             |
| meetings   | a calendar event becomes a meeting, and the Granola note joins it                                                                                                                                                                                                                |
| privacy    | a teammate sees an email on the record but not its body, in the thread or in search, until its owner shares their mail                                                                                                                                                           |
| reply      | a reply written on the record is sent and comes back onto its thread                                                                                                                                                                                                             |
| story      | two years of the owner's mail, calendar and recordings, printed from the fund's story, land once each on the companies the import made; a deal in diligence reads in the story's order with its write-ups and files; a deal passed on ends with the pass                         |
| team       | each of the other seven members connects their own Gmail and Calendar and holds their share of the story; one sync brings them in, an email two of them hold is one email each can read, and nobody reads an email they are not on                                               |
| trade      | a space's trade publication, printed from the story, is added as a feed filed under that space, and its headlines name companies the space holds; what it printed more than ninety days ago is not kept                                                                          |
| writeup    | on the day the fund moves in, the owner types a space's criteria, an assistant offers how the space wants its memos worded and files a deal's note, memo and tasks from the story, and the deal then reads back whole on its record, on Tasks and in one request for its context |

The journeys share one workspace and run in name order. That is deliberate. A model set up by the first journey is there for the import, a second recorder is on the page when the first one's journey runs, and the journeys have to hold anyway.

## Time

The suite runs under the real clock. A journey that needs time to pass runs the due job itself, and in two places ages a row by SQL: the storage poll's ten-minute interval and the sign-up limiter's window.

`scripts/sim-clock/` holds a proof that the whole stack runs under a clock we move, with libfaketime on Linux. Its README has the measurements. The short version is that Node, Postgres and the app follow the clock, and a jump has costs. A cron that should have fired inside the jump is lost, an active job expires, and a thirty-day jump deletes queued jobs older than their retention. TLS to real hosts breaks at thirty days. None of that is wired into `pnpm sim` yet. When it is, the world file's `at` field is already what a moved clock would read.

## Findings

Found by running the journeys. Most are fixed on this branch, each in its own commit, and a fix that had a design choice says which one was made. What is still open is listed first and is not ticketed.

Open:

1. When the member whose mailbox first brought in an email disconnects, its attachment's file goes out of reach, even if a second member's mailbox holds the same email. The file is fetched with the first mailbox's own message id.
2. A member with two Gmail addresses has one set of mail settings in effect: saving them for one address changes how the bodies from both are shared, and a reply leaves from the address connected first.
3. A member who shares their mailbox's mail with the workspace does not widen an email another member's mailbox brought in first. That email follows its first holder's setting.
4. An email one member's rules exclude is kept when another member's mailbox holds it too.
5. A row that attaches by its domain or its address overwrites values the record already holds. The choice made: leave it, because that match is exact, the preview shows it and the batch can be undone. A row matched by name only fills blanks.
6. The ingress cannot check Fathom's webhook signature, so Fathom is poll only. The choice made: leave it. A poll every fifteen minutes is soon enough for a meeting's notes, and checking Fathom's signature is new work in the ingress.
7. A recording a teammate shared with a member inside Fathom comes in on that member's key.
8. The web import tests print a `pg` warning about a query sent while another is running. Nothing fails, and the test that causes it has not been found.

The import is fast enough: one pass of 2,141 deals, their 2,141 companies and 1,334 founders commits in about 75 seconds.

Fixed on this branch:

- A Gmail attachment was fetched from the real API under the fake switch. It now comes from the fake mailbox.
- Exa ran against the live service under the fake switch. It has a cassette now.
- A website read, a feed poll and a clip reached the real internet under the fake switch. They read the world file now.
- The worker took one job per queue every two seconds, so thirty emails' follow-on jobs needed 1.4 seconds of work and 58 to drain. A worker now fetches again as soon as its job is settled and an idle queue still polls at its interval. 300 emails settle in about a minute, where 60 took two.
- Meeting notes held two ticks named "Transcript" once two recorders were connected. Each recorder's ticks and its Disconnect are now named for the recorder.
- Two option changes made on Meeting notes before the first save returned overwrote each other. Each save is now built from the latest settings and the saves run in order.
- Under the fake switch the Enrichment page said Apollo needed a key. A keyed plugin with an in-repo fake now reads as having its key when the switch is on, and nothing changes when it is off.
- A select or status cell read only when it was spelled as an existing option, so the old tool's nine stage names read 0 of 2,141. A cell now reads its option whatever its case, spacing or punctuation, and the mapping step lists every value that still reads as none, with a pick for each. The fund journey imports the old tool's stage names and picks the ones that need it.
- A member column matched on email only, so the old tool's champion names read 0 of 2,141. A member cell now reads a name as well as an address, and a name two members share reads as neither. A cell naming two champions is refused with the reason, because the owner field takes one. Those 59 deals take the importer as owner. The fund journey imports the champions by name.
- An email's body was never embedded, so search by meaning could not reach mail. It is embedded now, when the email is filed, and the ai journey finds an email by words only its body holds. The choice made: a mail body goes to the embedding provider the workspace pinned, as its attachments' text and its summary already did. A private email's chunks answer only the people who may read that email, by the rule that guards a private note, and the privacy journey holds with embeddings on.
- The preview's head wrote "2141 create" and its button "Commit 2,141 rows". The head groups thousands now, and the journey reads the count as the page prints it.
- The label picks were not kept for the next pass. A new Spaces column now arrives with every label an earlier committed import took to a space already picked, so a second sheet asks only about labels the first never saw.
- Fathom has no folders, so every meeting a member's key could read was shared with the workspace, their one-to-ones with a colleague included. Fathom is now asked only for meetings with somebody from outside, and one that answers internal anyway is left where it is. The choice made: no tick for internal meetings, because the calendar does not file a meeting among the team either. A recording a teammate shared with the member inside Fathom still comes in on the member's key.
- A deal's context held nothing of its company. Mail and meetings stand on the company and its people, and a space holds the company, so an assistant asked whether a deal was ready for committee read the deal's stage and none of what was said or what its space asks. A deal now reads its company's filings and its company's and people's conversations as its own. The choice made: read through the company, and do not file every deal in a space, because a company is what a space holds.
- A Gmail or Calendar plugin bound one connection for the whole workspace, so a second member could not sync their own mailbox. Every member's Gmail and Calendar now syncs on its own connection, from its own cursor and with its own mail settings, as the recorders already did, and the mailbox that was bound keeps its place without syncing again. The choices made: an email two members hold is one email, and the second holder is given leave to read it, since they hold it themselves; an email one member holds stays private to them; a send leaves from the sender's own mailbox; an event on two calendars is one meeting; when the bound mailbox is disconnected another member's takes its place, so the rest keep syncing. Drive already read each linked folder with the connection of the member who linked it. The mailboxes journey proves each of these with a second member.
- One column fed one field and one pass filled one object, so an export row that holds a company, a deal and a founder went in three times. One pass of a deal sheet now makes or finds each row's company and founder. The choices made: a reference column that makes its record can carry that record's own fields from other columns (Company › Domain, People › Email), the company and the person are found by their own identity before one is made, a deal with no name column takes its company's name, and a Spaces column files the deal and its company. The fund journey imports the old tool's export once.
- Nothing took the old tool's created date, so every record was born on import day and time in stage started there. A column can now be mapped to Created. The choices made: it dates each record the import creates, that record's birth in its history and a deal's time in stage; the company and the person a row makes take the row's day; a record that is attached keeps its own; a day in the future is refused.
- A meeting between members only was never filed, whatever its title named, so the investment committee on a deal did not reach the deal's company. And a meeting stood on a company's record only when somebody from the company was in it, so a reference call with a customer landed on the customer alone. A meeting's title now names a company when it holds the company's name as whole words, and the meeting is filed on that company beside whatever its attendees resolve to. The choices made: only a live company counts, a name under four characters never matches, the longer of two nested names wins, two unrelated names match neither, a committee is filed only when its title names a company, and the title's edge follows a rename as an attendee's does.
- A sheet of bare names made a second company for each name the workspace already held. The mapping step said "Match on name." and the plan read every row as new, so the fund's side sheet of startup names twinned dozens of companies and the duplicate scan offered more than a thousand pairs. A row with no identity key now attaches to the one live record of its name. The choices made: the match ignores case and spacing and nothing else, a name several records share creates a new record and says so, the preview marks a row matched by name, a person can overrule one row either way before the commit, and a row matched by name fills what the record leaves blank and overwrites nothing it holds, because a name is a weaker match than a domain. At full size 78 of the side sheet's 300 rows now attach, one name is on two companies where 60 were, and the pairs the duplicate scan still offers are near matches such as a name with and without its legal suffix.
- Labels folded into spaces one pick at a time: 147 labels took 135 picks. Labels ticked together in the Spaces panel now take one space in one pick, and the single pick stays. The fund journey folds its 135 labels in 12 picks.

Looked into and found sound:

- A teammate's Reply and Forward on a thread that is private to someone else's mailbox. The composer opens with the recipient and no quoted words, a forward carries the headers and none of the body, and Review offers "Connect Gmail to send" with no Send. The privacy journey asserts all of it now.
- A deck that arrives by mail gets a kind proposed and is not read into fields. Reading a deck is something a person presses. No journey presses it yet.
- Apollo's answer for one well-known space company's domain described a 57-person firm in another industry. The answer names the same domain, so the record is wrong at Apollo and nothing in it says so. Enrichment fills blanks only and keeps the receipt, which is the defence there is.
- The sign-up limiter refuses a third sign-up from one address inside ten seconds, and the fund journey trips it. Three people finishing the join form in the same ten seconds is the simulation's pace, not a team's, and the next try goes through. Sign-up is by invite only, so the limit is what slows somebody guessing an invite. The choice made: leave it, and the journey clears the limiter between its joins.

Limits of the fakes, so nobody mistakes them for coverage:

- The fake Drive's export of a Google Doc is not a real docx, so its text cannot be extracted. The Drive journey uses PDFs.
- The stand-in model answers from rules. It proves the app asked the right thing and used the answer. It says nothing about whether a real model's answer is any good.
- Two fakes have been checked against the real service, from a local run whose recordings stay out of the repo: Apollo's organisation lookup and Exa's search, whose live answer decodes through the plugin as the cassette's does. Fathom's fake has not been, because the stored key was refused.

## What is not built

- The clock is not wired in, so nothing checks a schedule firing on its own, a token expiring, or a task going overdue.
- No journey moves a deal through stages, uses the portfolio ledger, or exercises templates, the mandate or Today.
- One deal and its space are written up from the story. The other deals' notes, tasks and memos, the other eleven spaces' criteria and every glossary are generated and not yet written into the app.
- Only the owner's recorder is connected. The story has a second partner recording in Fathom, and those recordings are generated and not played in.
- The older journeys (ai, drive, email, enrichment, feeds, meetings) still bring a company of their own, not one of the fund's.
- The story arrives in one sync. Nothing yet plays it forward day by day, because that needs the clock.
- CI does not run `pnpm sim`. It needs Chromium and the pgvector Postgres the unit job already has.
- A run against real accounts, to check the fakes against the services, stays a separate local run. It needs a test Google account and its own OAuth client.

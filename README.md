# jobsearch-noc-tools

Twenty-two command-line tools for working with Canadian job postings: NOC and TEER classification, Express Entry eligibility, wage bands, ATS extraction, queue triage. No LLM calls, no API keys, no accounts — every one of them answers its question from a page fetch or from data already on disk.

**Most of these are add-ons to [career-ops](https://github.com/santifer/career-ops)**, an open-source job-search system: they read the files it keeps — the pending queue, the application tracker, the profile — so they belong inside that checkout. Five work on their own, with nothing but Node: `wage-check`, `relocation-cost`, `ei-check`, and `jobbank-prescreen` / `jobbank-validthrough` when given a `--url`.

They were written against live postings over several months, and each exists because something went wrong without it. The comments say which mistake, and on what date. That is the useful part: a filter that looks reasonable and quietly drops the postings you were looking for is worth more as a documented failure than as clean code.

## The organising constraint

Express Entry counts only NOC **TEER 0–3** work. A posting outside that band is not a weaker option — it does not count at all. Several tools exist purely to establish that fact before any time is spent reading the posting.

Job Bank publishes the NOC as a discrete field, which makes the TEER — the second digit — readable for free. At national search volume most results fall outside the band, and every one of them would otherwise be read in full to reach the same conclusion.

## Why these are scripts and not prompts

These are built to run **beside** an AI agent, not inside one. Every tool here does work an agent would otherwise do by reading, and reading is the expensive part. Three distinct savings, each measured on real runs rather than assumed:

**1. Decide before the model reads anything.** Of the first five Job Bank postings put through a model worker, three were rejected on facts the page already states in plain HTML — a sub-floor wage, a `Languages: Bilingual` line, a years-of-experience bar. Each of those cost roughly 68k tokens to rediscover. `jobbank-prescreen` reads them for free, and `jobbank-validthrough` answers "is this still open" the same way. On a national sweep most results fall outside the target TEER band, so this is where the bulk of the budget goes if nothing catches it first.

**2. Stop paying twice for text you already have.** A model has no "refer to what I read" operation — everything that lands in a file is generated again, character by character. So a quote from a job posting is billed on the way in *and* on the way out, and output tokens are the expensive side. Two evaluation reports measured 22 and 23 KB, and much of that was not judgment: the left column of a requirements table is verbatim from the posting, the right is verbatim from the CV, and half the summary fields already exist in prescreen output. `report-scaffold` assembles that mechanical half from disk; the model then writes only the parts that are actually judgment. `tracker-row` does the same for a tracker line.

**3. Never search for a fact that fits in a file.** `wage-check` answers a wage-band question from a local snapshot rather than a web search plus a model call. `ei-check` quotes legislation verbatim instead of recalling it — the case where a plausible paraphrase is worse than no answer at all. `relocation-cost` computes from a table.

There is a fourth saving that is not about tokens: **an agent's attention.** A queue with 589 unscreened rows cannot be read by anyone, human or model. `queue-screen`, `queue-geo` and `queue-brief` reduce it to a working list, so what reaches the model is the part that needs a decision.

None of this replaces the model's actual job — judging fit, weighing trade-offs, writing to a person. It removes the part that was never judgment in the first place.

## Filters: what judges you, and how to turn it off

**Read this before trusting any verdict.** These tools were written for one real search, and a filter that fits its author fits nobody else. A confident `hard-fail` on a posting you could have taken looks exactly like the tool working — which is the failure mode to watch for.

Everything personal has been pulled out into one place per tool, and the defaults now judge as little as possible. Nothing here rejects a posting on a criterion you did not set:

Each setting below is a plain JavaScript value you edit in the file named, or a command-line flag. None of them is a config file, and none is related to career-ops's own `config/profile.yml` — open the file, change the value, save.

| Tool | What it can rule out | Where to change it |
|---|---|---|
| `jobbank-gates` | language, driving licence, heavy lifting, province, TEER band, supervision, years of experience | edit the `PROFILE = { … }` object at the top of `scripts/jobbank-gates.mjs` |
| `jobbank-prescreen` | TEER band, years of experience | command-line flags: `--teer 2,3`, `--max-experience N`. Defaults to TEER 0-3 |
| `soft-requirements` | postings whose text states a hard requirement | edit the `TRIGGERS`, `SIGNALS` and `CARVE_OUTS` word lists in `scripts/soft-requirements.mjs` |
| `queue-screen`, `scan-ats-screened` | the same, through that predicate | same lists, same file — both import the predicate rather than defining their own |
| `queue-brief` | nothing — it only labels rows | the `HEURISTIC = []` array in `scripts/queue-brief.mjs`, empty by design |
| `queue-order` | nothing — it only sorts | the `CITIES` coordinate table in `scripts/queue-order.mjs` |

Three things worth knowing about the defaults:

**TEER band.** Express Entry counts TEER 0-3, and that is what the tools default to. Narrow it only if your language level does not clear TEER 0/1, which require CLB 7 — then `--teer 2,3` is the honest band for you, and a lie for the next person. TEER 4/5 never counts, whatever you pass.

**Gates are off until you switch them on.** Inside that `PROFILE` object in `scripts/jobbank-gates.mjs`, the keys `hasDrivingLicence`, `heavyLiftingOk` and `hasSupervisorTitle` are `null` by default, and `languagesNotSpoken` and `provincesExcluded` are empty. A gate in that state reports what the posting says and passes it. Set `hasDrivingLicence: false` and postings demanding a licence start failing — which is right for you and wrong for a driver.

**Delete what can never apply.** If you speak French, or you drive, or you live in the province a gate excludes, remove that gate's block rather than leaving it configured to `null`. A gate that cannot fire is a gate that will confuse whoever reads the code next — including you, in six months.

Every tool that filters says so in its own header, with the reasoning and the measurement behind it. None of them writes to your queue or tracker: a `fail` is a recommendation, and the posting stays where it was.

## Installing

Most of these read the files a [career-ops](https://github.com/santifer/career-ops) install keeps — the pending queue, the tracker, the profile. Clone into that checkout so the paths line up:

```
cd career-ops
git clone https://github.com/ronanime-arch/jobsearch-noc-tools tmp && \
  cp -r tmp/scripts tmp/lib tmp/templates . && rm -rf tmp
```

Node 22+. Two npm packages, both already present in a career-ops install: `js-yaml` and `playwright`.

Five tools need nothing but Node and work in any directory: `wage-check`, `relocation-cost`, `ei-check`, `jobbank-prescreen` (with `--url`), `jobbank-validthrough` (with `--url`).

## Job Bank

**`jobbank-prescreen.mjs`** — reads a posting and reports what the page already states in plain HTML: NOC and TEER, wage, languages, education, years of experience. Handles both page shapes — native postings with a structured Overview block, and aggregated ones (Talent.com, CareerBeacon, Indeed) carrying only free text.

It is a **report, never a gate**. `verdict: fail` means a stated requirement contradicts your profile; you decide what that is worth. Anything unreadable is `unknown`, never a silent rejection. Exit code is always 0.

**`jobbank-validthrough.mjs`** — reads the `validThrough` date out of the page's structured data. Generic liveness checkers get Job Bank wrong specifically because the page keeps its apply control after the posting expires, so "looks alive" and "is alive" diverge exactly where it matters.

**`jobbank-local.mjs`** — radius search from a postal code, deduplicated against what you have already seen and grouped by NOC/TEER. The postal code is an argument, not a setting — nothing to configure, pass your own:

```
node scripts/jobbank-local.mjs --postal M5V3L9 --radius 10 --prescreen
```

`--radius` is in kilometres and defaults to 5. Job Bank steps it in **multiples of 5, from 5 to 500 km** — anything else is ignored silently rather than rejected, so you get a count for some other radius and nothing tells you. The script warns when the value is not a multiple of 5 in range. Remote postings are included by default, because a radius search drops them otherwise; `--no-remote` turns that off. `--all-sources` lifts the filter that hides postings relayed from indeed.com. "Already seen" is judged against your tracker, your reports and this tool's own earlier output, so a posting you have already decided on is not prescreened again.

**`jobbank-gates.mjs`** — deterministic check of hard gates from your profile against Job Bank's structured fields.

**`parsers/jobbank-search.mjs`** — search-results parser, usable as a scan target.

## The queue

**`queue-geo.mjs`** — geographic slice. Cities match on whole word boundaries and the province is verified separately, because a plain grep for `Maple` pulls in `Maple Ridge, BC` from the other end of the country. Rows reading `2 Locations` are expanded from the JD cache — otherwise the nearby jobs are exactly the ones lost. A location field saying `Ontario` does not prove the country: `Ontario, California` exists.

**`queue-brief.mjs`** — slice by TEER and archetype, so a report groups by what decides the outcome rather than by wording.

**`queue-screen.mjs`** — runs the whole pending queue through the filter that belongs to it and returns a working list instead of six hundred lines.

**`queue-order.mjs`** — orders a prescreen result: distance, then expiry, then rate.

**`pipeline-audit.mjs`** — finds queue rows that should have been closed long ago: application already sent or report already written, row still open.

## ATS

**`fetch-ats-jds.mjs`** — downloads full JD text for every non-Job-Bank pending URL. Provider-aware, no browser.

**`fetch-icims-jds.mjs`** — second pass for iCIMS, which answers a plain GET with HTTP 405 on every tenant and hides the JD body in an iframe, so a generic extractor recovers only the title.

**`scan-ats-screened.mjs`** — ATS sweep with the agreed filter applied *before* the queue, not after.

**`soft-requirements.mjs`** — text-only pass over downloaded JDs. Carve-out phrases are cut before matching, otherwise "no experience required" rejects the very postings the run exists to find.

## Money and rules

**`wage-check.mjs`** — checks an advertised rate against the published band, offline:

```
$ node scripts/wage-check.mjs --noc 62010 --region toronto --rate 24.00
✅ NOC 62010 · TEER 2 · Sales supervisor - retail
   Band:       low $17.60 · median $23.00 · high $42.31   (Job Bank, as_of 2026-08-22)
   Advertised: $24.00/h  →  1.04x median
   Unit check: $24.00 x 40 h x 52 = $49,920/year
   Verdict:    PLAUSIBLE — an ordinary market rate for this occupation and area.
```

The unit check earns its place: a rate quoted per hour, per week and per year are three different offers, and annualising makes a quietly bad one visible.

**`relocation-cost.mjs`** — what moving for a job actually costs, which decides whether a higher rate in another province is a raise or a loss.

**`ei-check.mjs`** — local reference for Employment Insurance rules, quoting the Act and Regulations **verbatim** with section numbers. It reports what the text says and refuses everything else: never calculates a benefit, never decides eligibility. Questions that do not follow from published rules at all (why a reporting cycle shifted, amounts from a ROE) are a separate category that returns "ask the line", not a guess. **Output is in Russian**; the quoted legislation is in English.

## Applications and tracking

**`workday-fields.mjs`** — turns a CV into what a Workday application needs. Output is plain ASCII: long dashes break form parsers.

**`workday-autofill.mjs`** — browser-console snippet filling Workday's Work Experience fields.

**`report-scaffold.mjs`** — builds an evaluation-report skeleton so verbatim posting text never has to pass through a model on the way out.

**`tracker-row.mjs`** — assembles the tracker TSV row from a finished report.

**`tidy-output.mjs`** — files generated output into folders. Imports only read, `mkdir` and `rename` from `node:fs` — it cannot delete anything, and a name collision skips rather than overwrites.

**`session-rules.mjs`** — prints the house-rule sections of your `_custom.md` at session start, as a hook.

## Data freshness

`scripts/data/noc-wages.json` and `templates/relocation-costs.yml` are snapshots, each stamped `as_of`. Wage bands and moving costs both drift — check the date before trusting a number. `scripts/data/ei-rules.json` quotes legislation, which moves more slowly, but carries `as_of` too.

## What this is not

Not a job board, not a scraper farm, not an autosubmitter. Nothing here sends an application anywhere. Tools that could write only write where told, and the one that moves files cannot delete.

`lib/is-main-module.mjs` and `lib/local-today.mjs` are taken from career-ops (MIT, © 2026 Santiago Fernández de Valderrama).

## License

MIT.

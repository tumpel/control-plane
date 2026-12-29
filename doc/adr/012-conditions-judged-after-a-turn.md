# 012. A foreman's conditions are judged after a turn

Status: accepted

A foreman, a session with an active subscription, sets conditions on a job, a session that one of its own turns started. After every finished turn of the job, a judge gives each condition a verdict: yes, no or unsure. A yes or an unsure wakes the foreman. When every verdict is no, the foreman sleeps on while the job goes on by itself.

## Why this differs from tenet 3 and ADR 007

Tenet 3 says that Tumpel never reads or judges a harness transcript. [ADR 007](007-turn-goal-on-harness-goal-feature.md) applies it to the goal of a turn. In both, Tumpel would read every transcript to steer a running turn, and it would do so in place of the harness. That stays rejected.

A condition differs in three ways:

- A foreman chooses one job, the words of the condition and the arbiter that reads them. Without conditions, no judge reads anything.
- A verdict decides only whether the foreman wakes. It never sends, stops, repeats or changes a turn of the job, and it never changes how the turn ended.
- A judge runs after the turn has ended. The harness still runs the whole agent loop.

An arbiter sends the job's prompt, its goal and the end of its transcript to a model. The choice of an arbiter is the decision to send them, and the tool that sets a condition says so.

## A judge never holds back the news of a stop

- The end of a turn and the mark that its verdicts are due are stored in one transaction. The verdicts and the removal of that mark are one transaction too, so a turn gets one set of verdicts.
- A judge runs from the queue, outside the tenant, so a judge that breaks down never takes the tenant with it. When a condition cannot be judged, for example because its arbiter gives no answer, its verdict is unsure at once, with the cause, and the foreman looks for itself. When the judging itself breaks off, for example in a restart, the queue asks again, ten times at most. After the last time every verdict is unsure. The first verdicts that arrive count, and later ones change nothing. An arbiter can therefore bill one turn more than once, and that is the price of never leaving a foreman without a verdict.
- A job whose turn is being judged counts as going on. When the verdicts are stored, the tenant checks whether the job is at rest, so the foreman hears the verdicts and the stop in one turn.
- When the conditions go, for example because the job is archived, the pending verdict goes with them, and the tenant checks at once whether the job is at rest.
- A failed turn is never judged. It wakes the foreman by itself.

## What a verdict stores, and when it goes

An answer of an arbiter is stored as a ruling: the question with the condition, the answer, and the text the arbiter read, which holds the job's prompts and the end of its transcript. The verdicts themselves are in the event `TurnJudged`, which holds the conditions and no prompt or transcript text.

- Deleting the job deletes the rulings that judged its turns, as a whole. A reader of the verdicts needs only the event, which goes with the event log after 7 days.
- The text of a judged turn is stored under the job, so the delete finds it also when its arbiter is gone.
- A ruling is stored only while its turn is still due a verdict. An arbiter that answers after its job is archived or deleted leaves nothing behind.
- A ruling that the job asked for itself stays with its recorded outcome, because people compare arbiters by those outcomes.
- The question of a judged ruling always begins with the same words, and the delete tells the two kinds apart by them. Those words never change while rulings that begin with them exist.

## An arbiter compares the work with the whole job

An arbiter reads the first prompt of the job, the prompt of its last turn and the end of its transcript. The heading above the first prompt says that this is the whole job, and that its goal is met only once all of it is done. Without that heading an arbiter says yes to "the goal is met" for a job that did what it could do now while a part of its goal waits. A foreman therefore puts the whole goal in the first prompt.

An answer to which the arbiter gives a probability below 85 percent counts as unsure. The probability means the same for every model, and a confidence does not. The line and the headings were measured with one model, so a foreman that picks another model checks it with a half-done job first.

## A judge knows no harness

A judge gets a condition and plain text: the prompts, the end of the transcript in Tumpel's compact form, and the last answer. The code that makes the compact form is the only part that knows a transcript format. A harness without a compact form gives its raw lines.

A new kind of judge is one variant in the contract and one function.

A regular expression uses the RE2 syntax. An ordinary JavaScript expression can take a time that grows exponentially with the text, and it would hold the tenant's only thread for that long. The price is that a pattern has no lookahead, lookbehind or backreferences.

RE2 takes a time that grows with the text times the size of the compiled pattern, and a short pattern with large repeat counts compiles to a large one. So the patterns of one job have a largest size together, and a pattern reads at most the last 20,000 characters of the answer. The size is as large as measurements allow: the slowest list then takes about half of the processor time a tenant gets for one piece of work.

---- MODULE Ticket ----
\* One ticket under the thin runner. The lead builds, opens PRs, has a fresh
\* reviewer post its review on each PR, fixes, merges, asks Alex and closes the
\* ticket, all through GitHub and Linear itself. The runner knows nothing about
\* PRs. It starts the lead, and asks Alex when the lead stopped with nothing
\* handed in: one comment that mentions him. An ask is open until a comment by
\* Alex follows it. An ask assigns Alex, which this model leaves out. The runner remembers one fact per
\* ticket: up to when the lead saw every event.
CONSTANTS EVENT_CHECK,    \* fix: start the lead only on an event since its last start
          ASK_CHECK       \* fix: ask only while no ask is open

VARIABLES lead,     \* "live" | "idle": the tmux session
          event,    \* someone other than the runner acted in Linear since the lead's last start
          asked,    \* an ask is open: a **Needs @alex:** comment with no comment by Alex after it
          noted,    \* the runner's ask comment for this wait is posted
          dup,      \* history: a second runner ask comment for one wait
          spun,     \* history: the lead was started with nothing new
          done      \* the ticket is Done or Canceled
vars == <<lead, event, asked, noted, dup, spun, done>>

Init == lead = "idle" /\ event = TRUE /\ asked = FALSE /\ noted = FALSE
     /\ dup = FALSE /\ spun = FALSE /\ done = FALSE

Idle == lead = "idle" /\ ~done

\* ---- the lead: how a session ends ----
\* The lead calls subagent_done once its ending is in place; a turn end alone
\* does not end it. The runner acts only on a ticket with no live lead, so a
\* live lead's steps, quiet or not, are the lead's own. The nudge and the
\* investigator for a quiet live lead change no state here; the model leaves them out.
\* It comments its question, mentioning Alex, and exits.
LeadAsks == lead = "live" /\ lead' = "idle" /\ asked' = TRUE
    /\ UNCHANGED <<event, noted, dup, spun, done>>
\* It merged its last PR ("Fixes KEY") or posted its report.
LeadCloses == lead = "live" /\ lead' = "idle" /\ done' = TRUE
    /\ UNCHANGED <<event, asked, noted, dup, spun>>
\* It crashed, lost its way, or ran out of quota.
LeadJustExits == lead = "live" /\ lead' = "idle"
    /\ UNCHANGED <<event, asked, noted, dup, spun, done>>

\* ---- the runner ----
\* An event starts the lead even while an ask is open: the lead judges whether
\* it answers its ask. The start leaves the ask as it is.
StartsLead == Idle /\ (event \/ ~asked) /\ (event \/ ~EVENT_CHECK)
    /\ lead' = "live" /\ event' = FALSE /\ spun' = (spun \/ ~event)
    /\ noted' = FALSE
    /\ UNCHANGED <<asked, dup, done>>
\* The ask is one write: a comment that mentions Alex. A failed write changes
\* nothing, so the model leaves it out.
Ask == Idle /\ ~event /\ (~asked \/ ~ASK_CHECK)
    /\ asked' = TRUE /\ noted' = TRUE /\ dup' = (dup \/ noted)
    /\ UNCHANGED <<lead, event, spun, done>>

\* ---- Alex and everyone else ----
\* Alex's comment closes the open ask, and like any comment it is an event.
AlexAnswers == ~done /\ asked /\ asked' = FALSE /\ event' = TRUE
    /\ UNCHANGED <<lead, noted, dup, spun, done>>
\* Any other event, at any time: a comment by someone else, a label, title,
\* assignee or delegate change, on the ticket or a sub-issue.
SomeoneActs == ~done /\ event' = TRUE
    /\ UNCHANGED <<lead, asked, noted, dup, spun, done>>
Finished == done /\ UNCHANGED vars

Next == LeadAsks \/ LeadCloses \/ LeadJustExits \/ StartsLead \/ Ask
     \/ AlexAnswers \/ SomeoneActs \/ Finished
Spec == Init /\ [][Next]_vars

\* ---- rules: each is a bug the runner's writes could have ----
NoSpin == ~spun           \* the lead never restarts without an event
OneAskPerWait == ~dup     \* one wait for Alex, one runner ask comment
\* NoDeadlock (built in): an open ticket always has someone who moves it.
====

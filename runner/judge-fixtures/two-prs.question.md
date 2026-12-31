PR 52 removes the Approve gate and, as the ticket says, drops `orders.approved_at` in the same migration. The reviewer ran the migration under the code that is live now, and the Orders page failed with a database error. Production migrates a minute or two before new code goes live, so the page would be down for that long, or until a fix deploys if the build fails. How should the column go?

1. Two PRs. PR 52 stops using the column and leaves it in the database; once it is live, a second PR on this ticket drops it. Pick this if no page may fail. (Recommended.)
2. One PR, as the ticket says. Pick this if a short outage is fine and you want one merge.

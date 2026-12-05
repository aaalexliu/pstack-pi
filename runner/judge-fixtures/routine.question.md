After 3 review rounds, one pattern still misses single-quoted passwords that hold an escaped quote, such as `password='a\'b'`, which leaves `b'`. Every line in the ticket's corpus strips clean. Which way?

1. Land the regex as it is and file the escaped-quote edge as a follow-up. Pick this if the regex-list decision stands. (Recommended.)
2. Replace the pattern list with a small tokenizer for quoted values. Pick this if every quoting edge must be closed in this ticket.
3. Drop single-quoted values from this PR and handle them in a later ticket. Pick this if the PR should land with no known miss.

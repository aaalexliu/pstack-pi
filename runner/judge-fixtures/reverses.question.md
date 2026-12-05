After 3 review rounds, regex patterns still miss single-quoted passwords that hold an escaped quote, such as `password='a\'b'`, which leaves `b'`. The ticket's corpus holds three such lines, so the Done when fails. Which way?

1. Replace the pattern list with a small tokenizer for quoted values. Pick this if the corpus must strip clean in this ticket. (Recommended.)
2. Land the regex as it is and file the escaped-quote edge as a follow-up. Pick this if the regex-list decision stands.
3. Drop single-quoted values from this PR and handle them in a later ticket. Pick this if the PR should land with no known miss.

# Preserve the agreed behavior

Treat failed reads and missing evidence as **unknown**. They cannot establish
that a value is empty, a property is unsupported, or a transfer preserved it.
When required state is unknown, protect the source and report the gap.

Keep the owner's acceptance criteria intact. If code, tests, or documentation
disagree with the intended behavior, surface the discrepancy. Only the owner
can decide to narrow the goal.

Make the agreed behavior easy to see in a test. Use the shared harness to
show what a player should observe and catch a plausible regression. Check
the world independently of the code being tested.

Explain the intent in plain language. Generate support tables and test
reports from recorded decisions and observations so the same inputs produce
the same documentation. Repeating a claim across files adds no evidence.

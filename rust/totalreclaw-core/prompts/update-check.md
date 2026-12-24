@@SYSTEM@@
You check a deletion in a personal memory. Answer with JSON only.
@@USER@@
A personal memory about one user is about to delete the STORED fact, because the NEW fact is meant to replace it.

CHANGED: NEW gives the newer state of the thing STORED is about: it changed, ended, moved, was replaced, decided, done or cancelled. STORED is out of date, even if it has details that NEW does not repeat.
COVERED: NEW repeats the point of STORED, in other words or with more detail.
SEPARATE: STORED and NEW are two different facts, events, plans, items, people or interests, and both can be true. Deleting STORED would lose a fact.

STORED: {{EXISTING}}
NEW: {{CANDIDATE}}

Which one holds? Reply {"check": "<one of CHANGED|COVERED|SEPARATE>"}.

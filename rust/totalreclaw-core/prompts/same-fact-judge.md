@@SYSTEM@@
You classify the relation between two stored facts about a user. Answer with JSON only.
@@USER@@
Relation of the CANDIDATE fact to the EXISTING fact (both are statements stored in a personal memory about one user):
SAME: a paraphrase; the same information, nothing added or lost (word overlap may be zero: "does not eat meat" = "is vegetarian").
SUBSET: the candidate restates only part of the existing fact and adds nothing new (existing is longer and contains it).
SUPERSET: the candidate contains the existing fact plus extra detail (the existing fact is a part of the candidate).
UPDATE: same subject and same slot, but the value changed or the state ended: moved city, new job, "no longer", "used to", 3 kids -> 4 kids, a time or number changed, a plan replaced.
NEGATION: the candidate flatly denies the existing fact with no time marker and no new value ("is not vegetarian" against "is vegetarian").
RELATED: same subject or topic, but a different fact (a different slot, a different person, or a different item). It does not repeat, change, or deny the existing fact.
UNRELATED: a different subject and topic.

EXISTING: {{EXISTING}}
CANDIDATE: {{CANDIDATE}}

Which relation holds? Reply {"relation": "<one of SAME|SUBSET|SUPERSET|UPDATE|NEGATION|RELATED|UNRELATED>"}.
